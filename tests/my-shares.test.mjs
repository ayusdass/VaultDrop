import assert from "node:assert/strict";
import {test} from "node:test";
import {shareList} from "../frontend/static/my-shares.mjs";

function memoryStore() {
  const data = new Map();
  return {
    data,
    get: async key => data.get(key),
    set: async (key, value) => { data.set(key, value); },
    destroy: async () => data.clear(),
  };
}

const entry = (id, expiresAt) => ({id, token: "t".repeat(43), name: `${id}.pdf`, size: 10, createdAt: 0, expiresAt});

test("My shares stays off until the first entry is saved", async () => {
  const store = memoryStore();
  const list = shareList(store);
  assert.equal(await list.enabled(), false);
  assert.deepEqual(await list.load(), []);
  assert.equal(store.data.size, 0);
});

test("entries are sealed with a non-extractable AES-GCM key", async () => {
  const store = memoryStore();
  const list = shareList(store, () => 1);
  await list.add(entry("a", 100));
  assert.equal(await list.enabled(), true);
  const key = store.data.get("key");
  assert.equal(key.extractable, false);
  assert.equal(key.algorithm.name, "AES-GCM");
  await assert.rejects(crypto.subtle.exportKey("raw", key));
  const sealed = store.data.get("list");
  assert.equal(sealed.iv.length, 12);
  assert.ok(!new TextDecoder().decode(sealed.data).includes("a.pdf"), "the list is stored as plaintext");
  assert.deepEqual(await list.load(), [entry("a", 100)]);
});

test("new entries come first, and remove, prune and clear work", async () => {
  let now = 1;
  const store = memoryStore();
  const list = shareList(store, () => now);
  await list.add(entry("a", 50));
  await list.add(entry("b", 100));
  assert.deepEqual((await list.load()).map(item => item.id), ["b", "a"]);
  assert.deepEqual((await list.remove("b")).map(item => item.id), ["a"]);

  now = 60;
  await list.add(entry("c", 200));
  assert.deepEqual((await list.load()).map(item => item.id), ["c"], "expired entries stay listed");

  await list.clear();
  assert.equal(await list.enabled(), false);
  assert.deepEqual(await list.load(), []);
});

test("an entry follows changes made on the manage page", async () => {
  const list = shareList(memoryStore(), () => 1);
  await list.update("a", {expiresAt: 5});
  assert.equal(await list.enabled(), false, "an update must not turn the feature on");
  await list.add(entry("a", 50));
  await list.update("missing", {expiresAt: 900});
  await list.update("a", {expiresAt: 900});
  assert.deepEqual((await list.load()).map(item => [item.id, item.expiresAt]), [["a", 900]]);
});

test("a tampered list fails to open", async () => {
  const store = memoryStore();
  const list = shareList(store);
  await list.add(entry("a", Date.now() + 1000));
  new Uint8Array(store.data.get("list").data)[0] ^= 1;
  await assert.rejects(list.load());
});
