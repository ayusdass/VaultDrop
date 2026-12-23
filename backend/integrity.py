"""Pin same-origin scripts, including worker dependencies unsupported by native SRI."""

import base64
import hashlib
import json
import mimetypes
import posixpath
import re
from functools import lru_cache
from pathlib import Path
from urllib.parse import parse_qs

from fastapi import HTTPException, Response
from fastapi.responses import HTMLResponse
from fastapi.staticfiles import StaticFiles
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import Headers

from .config import ROOT

FRONTEND = ROOT / "frontend"
STATIC = FRONTEND / "static"
PATTERN = re.compile(r'(src|href)="(/static/[^"]+\.m?js|/static/[^"]+\.css)"')
ENTRY = re.compile(r'<script type="module" src="(/static/[^"]+)"')
FOREVER = "public, max-age=31536000, immutable"


def sri(data: bytes, algorithm="sha384") -> str:
    checksum = hashlib.new(algorithm, data).digest()
    return algorithm + "-" + base64.b64encode(checksum).decode("ascii")


MANIFEST = json.loads((FRONTEND / "integrity.json").read_text())
VERSIONS = {path: hashlib.sha256(value.encode()).hexdigest()[:16] for path, value in MANIFEST.items()}
SCRIPTS = [path for path in MANIFEST if path.endswith((".js", ".mjs"))]
STATIC_IMPORT = re.compile(r'^(?:import|export)\b[^;"]*"(\.{1,2}/[^"]+)"', re.M)


def versioned(path: str) -> str:
    """A URL that changes with the content, so browsers can keep the file for good."""
    return f"{path}?v={VERSIONS[path]}"


# Modules import each other by plain path. The map points those imports at the versioned URLs.
IMPORT_MAP = json.dumps({
    "imports": {path: versioned(path) for path in SCRIPTS},
    "integrity": {versioned(path): MANIFEST[path] for path in SCRIPTS},
}, separators=(",", ":"))
MAP_CSP = sri(IMPORT_MAP.encode(), "sha256")


def verify_assets() -> None:
    expected = {f"/static/{p.relative_to(STATIC).as_posix()}" for p in STATIC.rglob("*")
                if p.is_file() and p.suffix in {".js", ".mjs", ".css"}}
    if expected != MANIFEST.keys():
        raise RuntimeError("The frontend integrity manifest does not match the asset inventory.")
    for url, value in MANIFEST.items():
        path = STATIC / url.removeprefix("/static/")
        if sri(path.read_bytes()) != value:
            raise RuntimeError(f"Invalid frontend integrity hash for {url}.")


@lru_cache
def module_graph(entry: str) -> tuple[str, ...]:
    """Every module the entry script needs, so the browser can fetch them at once instead of level by level."""
    found: list[str] = []
    queue = [entry]
    for path in queue:
        source = (STATIC / path.removeprefix("/static/")).read_text(encoding="utf-8")
        for name in STATIC_IMPORT.findall(source):
            target = posixpath.normpath(posixpath.join(posixpath.dirname(path), name))
            if target in VERSIONS and target not in queue:
                queue.append(target)
                found.append(target)
    return tuple(found)


def page(filename: str, **replacements) -> HTMLResponse:
    source = (FRONTEND / filename).read_text()
    entries = ENTRY.findall(source)
    source = PATTERN.sub(
        lambda m: f'{m[1]}="{versioned(m[2])}" integrity="{MANIFEST[m[2]]}" crossorigin="anonymous"', source)
    if entries:
        preloads = "".join(
            f'\n  <link rel="modulepreload" href="{versioned(path)}" integrity="{MANIFEST[path]}" crossorigin="anonymous">'
            for entry in entries for path in module_graph(entry)
        )
        source = source.replace("<head>", f'<head>\n  <script type="importmap">{IMPORT_MAP}</script>{preloads}', 1)
    for name, value in replacements.items():
        source = source.replace(f"<!--{name}-->", value)
    return HTMLResponse(source)


class IntegrityStaticFiles(StaticFiles):
    async def get_response(self, path: str, scope):
        if Path(path).suffix not in {".js", ".mjs", ".css"}:
            response = await super().get_response(path, scope)
            # Font and vendor paths carry their version. Other files are checked again on each use.
            named = path.startswith(("fonts/", "vendor/"))
            response.headers["Cache-Control"] = FOREVER if named else "no-cache"
            return response
        if scope["method"] not in {"GET", "HEAD"}:
            raise HTTPException(405)
        integrity = MANIFEST.get(f"/static/{path}")
        if integrity is None:
            raise HTTPException(404)
        try:
            data = await run_in_threadpool((STATIC / path).read_bytes)
        except OSError:
            raise HTTPException(404) from None
        if sri(data) != integrity:
            raise HTTPException(503, "Static asset failed verification.")
        version = VERSIONS[f"/static/{path}"]
        current = parse_qs(scope.get("query_string", b"").decode("latin-1")).get("v") == [version]
        headers = {
            "Cache-Control": FOREVER if current or path.startswith("vendor/") else "no-cache",
            "ETag": f'"{version}"',
        }
        # A proxy that compresses the file marks the tag as weak.
        if Headers(scope=scope).get("if-none-match", "").removeprefix("W/") == headers["ETag"]:
            return Response(status_code=304, headers=headers)
        return Response(data if scope["method"] == "GET" else b"", media_type=mimetypes.guess_type(path)[0],
                        headers={**headers, "Content-Length": str(len(data))})
