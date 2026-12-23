import assert from "node:assert/strict";
import {File} from "node:buffer";
import {test} from "node:test";
import {importShareKey, openEncryptedFile, prepareUpload} from "../frontend/static/crypto.mjs";
import {decodeFragmentBytes, encodeFragmentBytes, suggestPassword} from "../frontend/static/password.mjs";

test("password links wrap the file key with a random salt, IV and fixed PBKDF2 cost", async () => {
  const password = "a test-only passphrase";
  const file = new File(["the original content"], "example.txt", {type: "text/plain"});
  const result = await prepareUpload(file, {password});
  const again = await prepareUpload(file, {password});
  assert.match(result.fragment, /^#p1\.[A-Za-z0-9_-]{102}$/);
  const wrapped = decodeFragmentBytes(result.fragment.slice(4), 76);
  const second = decodeFragmentBytes(again.fragment.slice(4), 76);
  assert.notDeepEqual(wrapped.subarray(0, 16), second.subarray(0, 16));
  assert.notDeepEqual(wrapped.subarray(16, 28), second.subarray(16, 28));

  const source = new TextEncoder().encode(password);
  const passwordMaterial = await crypto.subtle.importKey("raw", source, "PBKDF2", false, ["deriveKey"]);
  const wrappingKey = await crypto.subtle.deriveKey(
    {name: "PBKDF2", hash: "SHA-256", salt: wrapped.subarray(0, 16), iterations: 600_000},
    passwordMaterial, {name: "AES-GCM", length: 256}, false, ["decrypt"],
  );
  const unwrapped = await crypto.subtle.decrypt({
    name: "AES-GCM",
    iv: wrapped.subarray(16, 28),
    additionalData: new TextEncoder().encode("VaultDrop file key p1"),
  }, wrappingKey, wrapped.subarray(28));
  assert.equal(unwrapped.byteLength, 32);

  const parts = [];
  for await (const part of result.parts) parts.push(part.body);
  const decoded = await openEncryptedFile(
    new Blob(parts).stream(), await importShareKey(result.fragment, password),
  );
  const decrypted = [];
  for await (const chunk of decoded.chunks) decrypted.push(new TextDecoder().decode(chunk));
  assert.deepEqual(decrypted, ["the original content"]);
  await assert.rejects(importShareKey(result.fragment, "wrong password"));
  wrapped[75] ^= 1;
  await assert.rejects(importShareKey("#p1." + encodeFragmentBytes(wrapped), password));
});

test("suggested passwords are random and easy to read", () => {
  const passwords = new Set(Array.from({length: 50}, suggestPassword));
  assert.equal(passwords.size, 50);
  for (const password of passwords) assert.match(password, /^([a-km-np-z2-9]{4}-){3}[a-km-np-z2-9]{4}$/);
});
