import assert from "node:assert/strict";
import {File} from "node:buffer";
import {test} from "node:test";
import {EncryptedFileError, importShareKey, openEncryptedFile, prepareUpload} from "../frontend/static/crypto.mjs";

const CHUNK_BYTES = 5_000_000;
const FIRST_RECORD = 20 + 4096 + 16;
const FULL_RECORD = CHUNK_BYTES + 16;

async function encryptFile(file) {
  const {fragment, parts} = await prepareUpload(file);
  const bodies = [];
  for await (const part of parts) bodies.push(part.body);
  return {fragment, ciphertext: new Blob(bodies)};
}

async function decryptFile(stream, key) {
  const {metadata, chunks} = await openEncryptedFile(stream, key);
  const bodies = [];
  for await (const chunk of chunks) bodies.push(chunk);
  return {metadata, file: new Blob(bodies)};
}

function fragmentedStream(bytes) {
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close();
        return;
      }
      const length = offset === 0 ? 3 : 16_381;
      controller.enqueue(bytes.subarray(offset, offset + length));
      offset += length;
    },
  });
}

test("encrypts file bytes and metadata, then returns them through a fragmented stream", async () => {
  const payload = Buffer.alloc(CHUNK_BYTES + 17, "this is test plaintext");
  const name = "<img onerror=alert(1)> Résumé.jpg";
  const input = new File([payload], name, {type: "image/jpeg"});
  const {ciphertext, fragment} = await encryptFile(input);
  assert.match(fragment, /^#[A-Za-z0-9_-]{43}$/);
  const bytes = Buffer.from(await ciphertext.arrayBuffer());
  assert.equal(bytes.includes(Buffer.from("this is test plaintext")), false);
  assert.equal(bytes.includes(Buffer.from(name)), false);
  assert.equal(bytes.includes(Buffer.from("image/jpeg")), false);
  assert.equal(bytes.includes(Buffer.from(fragment.slice(1))), false);

  const key = await importShareKey(fragment);
  const result = await decryptFile(fragmentedStream(bytes), key);
  assert.deepEqual(result.metadata, {name, mimeType: "image/jpeg"});
  assert.deepEqual(Buffer.from(await result.file.arrayBuffer()), payload);
});

test("uses a fresh 256-bit key per file and authenticates empty files", async () => {
  const input = new File([], "empty");
  const first = await encryptFile(input);
  const second = await encryptFile(input);
  assert.notEqual(first.fragment, second.fragment);
  assert.notDeepEqual(await first.ciphertext.arrayBuffer(), await second.ciphertext.arrayBuffer());

  const key = await importShareKey(first.fragment);
  assert.equal(key.algorithm.length, 256);
  const result = await decryptFile(first.ciphertext.stream(), key);
  assert.equal(result.file.size, 0);
  assert.deepEqual(result.metadata, {name: "empty", mimeType: ""});
  await assert.rejects(() => importShareKey(""));
  await assert.rejects(() => importShareKey("#" + "A".repeat(42) + "B")); // Noncanonical base64url.
});

test("authenticates the index, total, and final flag independently", async () => {
  const input = new File([Buffer.alloc(CHUNK_BYTES + 3, 7)], "two-chunks");
  const {ciphertext, fragment} = await encryptFile(input);
  const bytes = Buffer.from(await ciphertext.arrayBuffer());
  const key = await importShareKey(fragment);
  const header = bytes.subarray(0, 20);
  const prefix = header.subarray(12, 20);

  // Reconstruct the v1 IV and AAD independently to check the production encryptor.
  for (const index of [0, 1]) {
    const aad = Buffer.alloc(30);
    header.copy(aad);
    aad[20] = 1;
    aad.writeUInt32BE(index, 21);
    aad.writeUInt32BE(2, 25);
    aad[29] = index;
    const iv = Buffer.alloc(12);
    prefix.copy(iv);
    iv.writeUInt32BE(index + 1, 8);
    const start = FIRST_RECORD + index * FULL_RECORD;
    const record = bytes.subarray(start, start + FULL_RECORD);
    const params = {name: "AES-GCM", iv, additionalData: aad, tagLength: 128};
    const plaintext = await crypto.subtle.decrypt(params, key, record);
    assert.equal(plaintext.byteLength, index === 0 ? CHUNK_BYTES : 3);

    for (const [field, offset] of [["index", 24], ["total", 28], ["final", 29]]) {
      const changed = Buffer.from(aad);
      changed[offset] ^= 1;
      await assert.rejects(
        crypto.subtle.decrypt({...params, additionalData: changed}, key, record),
        {name: "OperationError"},
        `Changing only the ${field} must fail with the IV unchanged`,
      );
    }
  }

  // The metadata record uses counter 0, in a separate AAD domain from file data.
  const manifestIv = Buffer.alloc(12);
  prefix.copy(manifestIv);
  const manifestAad = Buffer.alloc(30);
  header.copy(manifestAad);
  manifestAad.writeUInt32BE(2, 25);
  const manifest = await crypto.subtle.decrypt(
    {name: "AES-GCM", iv: manifestIv, additionalData: manifestAad, tagLength: 128},
    key, bytes.subarray(20, FIRST_RECORD),
  );
  assert.equal(manifest.byteLength, 4096);
});

test("rejects wrong keys, chunk replacement or reordering, and length tampering", async () => {
  const {ciphertext, fragment} = await encryptFile(new File([Buffer.alloc(CHUNK_BYTES * 2, 3)], "two-full-chunks"));
  const bytes = Buffer.from(await ciphertext.arrayBuffer());
  const key = await importShareKey(fragment);
  const wrongKey = await importShareKey("#" + "A".repeat(43));
  await assert.rejects(() => decryptFile(ciphertext.stream(), wrongKey), EncryptedFileError);

  const first = bytes.subarray(FIRST_RECORD, FIRST_RECORD + FULL_RECORD);
  const second = bytes.subarray(FIRST_RECORD + FULL_RECORD);
  const start = bytes.subarray(0, FIRST_RECORD);
  for (const records of [[second, first], [first, first]]) {
    await assert.rejects(
      () => decryptFile(new Blob([start, ...records]).stream(), key),
      EncryptedFileError,
    );
  }

  const changedManifest = Buffer.from(bytes);
  changedManifest[20] ^= 1;
  await assert.rejects(() => decryptFile(fragmentedStream(changedManifest), key), EncryptedFileError);

  const changedHeader = Buffer.from(bytes);
  changedHeader[11] ^= 1;
  await assert.rejects(() => decryptFile(fragmentedStream(changedHeader), key), EncryptedFileError);

  await assert.rejects(() => decryptFile(fragmentedStream(bytes.subarray(0, -1)), key), /incomplete/);
  await assert.rejects(() => decryptFile(new Blob([bytes, "x"]).stream(), key), /extra bytes/);
});

test("the stream yields authenticated chunks before reading the final record", async () => {
  const input = new File([Buffer.alloc(CHUNK_BYTES, 9), "last"], "incremental");
  const {ciphertext, fragment} = await encryptFile(input);
  const bytes = new Uint8Array(await ciphertext.arrayBuffer());
  const boundary = FIRST_RECORD + FULL_RECORD;
  let sendFinal;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.subarray(0, boundary));
      sendFinal = () => {
        bytes[bytes.length - 1] ^= 1;
        controller.enqueue(bytes.subarray(boundary));
        controller.close();
      };
    },
  });
  const download = await openEncryptedFile(stream, await importShareKey(fragment));
  const first = await download.chunks.next();
  assert.equal(first.done, false);
  assert.equal(first.value.byteLength, CHUNK_BYTES);
  assert.equal(new Uint8Array(first.value)[0], 9);

  sendFinal();
  await assert.rejects(() => download.chunks.next(), EncryptedFileError);
  assert.equal(stream.locked, false);
});

test("round-trips a secret note and marks it in the encrypted metadata", async () => {
  const text = "Wi-Fi: hunter2\nDoor code: 4821 ✓";
  const {ciphertext, fragment} = await encryptNote(text);
  const bytes = Buffer.from(await ciphertext.arrayBuffer());
  assert.equal(bytes.includes(Buffer.from("hunter2")), false);
  const result = await decryptFile(fragmentedStream(bytes), await importShareKey(fragment));
  assert.deepEqual(result.metadata, {name: "note.txt", mimeType: "text/plain", note: true});
  assert.equal(await result.file.text(), text);
});

test("refuses notes that are too large, the wrong type, or view-only", async () => {
  const big = new File(["x".repeat(40_001)], "note.txt", {type: "text/plain"});
  await assert.rejects(prepareUpload(big, {note: true}), /Invalid secret note/);
  const html = new File(["<b>hi</b>"], "note.html", {type: "text/html"});
  await assert.rejects(prepareUpload(html, {note: true}), /Invalid secret note/);
  const plain = new File(["x"], "note.txt", {type: "text/plain"});
  await assert.rejects(prepareUpload(plain, {note: true, viewOnly: true, recipientLabel: "a"}), /Invalid secret note/);
});

async function encryptNote(text) {
  const {fragment, parts} = await prepareUpload(new File([text], "note.txt", {type: "text/plain"}), {note: true});
  const bodies = [];
  for await (const part of parts) bodies.push(part.body);
  return {fragment, ciphertext: new Blob(bodies)};
}
