"""Refresh the browser's pinned asset manifest after a deliberate frontend change."""

import base64
import hashlib
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
STATIC = ROOT / "frontend" / "static"
manifest = {}
for path in sorted(STATIC.rglob("*")):
    if path.is_file() and path.suffix in {".js", ".mjs", ".css"}:
        relative = path.relative_to(STATIC).as_posix()
        checksum = base64.b64encode(hashlib.sha384(path.read_bytes()).digest()).decode()
        manifest[f"/static/{relative}"] = "sha384-" + checksum
(ROOT / "frontend" / "integrity.json").write_text(json.dumps(manifest, indent=2) + "\n")
