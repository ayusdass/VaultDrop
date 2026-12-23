import assert from "node:assert/strict";
import {test} from "node:test";
import {ciphertextBody} from "../frontend/static/ciphertext-network.mjs";

test("private delivery spends one grant and loads R2 parts with no app credentials", async (context) => {
  const signal = new AbortController().signal;
  const calls = [];
  const endpoint = "/api/transfers/file-id";
  context.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push([url, options]);
    if (url === endpoint) return new Response(null, {status: 204});
    if (url.startsWith(endpoint)) {
      return Response.json({url: "https://private.r2.cloudflarestorage.com/object/" + url.at(-1)});
    }
    return new Response(url.endsWith("0") ? "first" : "second");
  });
  const stream = await ciphertextBody(Response.json({token: "disposable", parts: 2}), "file-id", "download", signal);
  assert.equal(await new Response(stream).text(), "firstsecond");
  assert.deepEqual(calls.map(([url]) => url), [
    endpoint + "/parts/0", "https://private.r2.cloudflarestorage.com/object/0",
    endpoint + "/parts/1", "https://private.r2.cloudflarestorage.com/object/1", endpoint,
  ]);
  assert.equal(calls[0][1].headers.Authorization, "Bearer disposable");
  assert.equal(calls[1][1].credentials, "omit");
  assert.equal(calls[1][1].headers.Authorization, undefined);
  assert.equal(calls[4][1].method, "DELETE");
});

test("legacy metadata honors the signed Range and never fetches the whole object", async (context) => {
  let range;
  context.mock.method(globalThis, "fetch", async (_url, options) => {
    range = options.headers.Range;
    return new Response("metadata only", {status: 206});
  });
  const json = Response.json({url: "https://private.r2.cloudflarestorage.com/old", range: "bytes=0-4131"});
  const stream = await ciphertextBody(json, "file-id", "metadata", new AbortController().signal);
  assert.equal(await new Response(stream).text(), "metadata only");
  assert.equal(range, "bytes=0-4131");
});

test("a dropped connection resumes the same grant without repeating or losing bytes", async (context) => {
  const endpoint = "/api/transfers/file-id";
  let paused = 0;
  let objects = 0;
  context.mock.method(globalThis, "fetch", async (url) => {
    if (url === endpoint) return new Response(null, {status: 204});
    if (url.startsWith(endpoint)) return Response.json({url: "https://private.r2.cloudflarestorage.com/object"});
    objects += 1;
    if (objects === 2) throw new TypeError("Failed to fetch");
    if (objects > 2) return new Response("0123456789");
    let sent = false;
    return new Response(new ReadableStream({
      pull(controller) {
        if (sent) controller.error(new TypeError("network error"));
        else controller.enqueue(new TextEncoder().encode("0123"));
        sent = true;
      },
    }));
  });
  const stream = await ciphertextBody(
    Response.json({token: "disposable", parts: 1}), "file-id", "download", new AbortController().signal, () => { paused += 1; },
  );
  assert.equal(await new Response(stream).text(), "0123456789");
  assert.equal(objects, 3);
  assert.equal(paused, 2);
});

test("a revoked transfer stops at once", async (context) => {
  let parts = 0;
  context.mock.method(globalThis, "fetch", async (url) => {
    if (url.includes("/parts/")) parts += 1;
    return new Response(null, {status: 404});
  });
  const stream = await ciphertextBody(
    Response.json({token: "disposable", parts: 2}), "file-id", "download", new AbortController().signal,
  );
  await assert.rejects(new Response(stream).text());
  assert.equal(parts, 1);
});
