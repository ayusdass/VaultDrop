import assert from "node:assert/strict";
import {File} from "node:buffer";
import {createHash} from "node:crypto";
import {test} from "node:test";
import {ciphertextSize, decryptMember, openBundle, prepareBundle} from "../frontend/static/bundle.mjs";
import {CHUNK_BYTES, EncryptedFileError, importShareKey} from "../frontend/static/crypto.mjs";
import {sanitizeFile} from "../frontend/static/metadata.mjs";
import {JPEG, jpegSegment} from "./metadata-fixtures.mjs";

const id = "a".repeat(32);
const other = "b".repeat(32);
const ids = Array.from({length: 20}, (_, i) => (i + 1).toString(16).padStart(32, "0"));
const hash = bytes => createHash("sha256").update(bytes).digest("hex");

async function encrypt(items, password) {
  const {fragment, parts} = await prepareBundle(items, id, ids.slice(0, items.length), password);
  const records = await Array.fromAsync(parts, async part => ({
    ...part, bytes: Buffer.from(await part.body.arrayBuffer()),
  }));
  const key = await importShareKey(fragment, password);
  const files = await openBundle(records[0].bytes, key, id);
  return {records, key, files};
}

async function read(key, bundle, file, position, get) {
  return Buffer.concat(await Array.fromAsync(decryptMember(key, bundle, file, position, get), x => Buffer.from(x)));
}

test("one password-protected link decrypts separate members on demand with matching cleaned SHA-256 hashes", async () => {
  const jpeg = new File([JPEG.subarray(0, 2), jpegSegment(0xfe, Buffer.from("private comment")), JPEG.subarray(2)], "sample.jpg");
  const content = Buffer.alloc(CHUNK_BYTES + 19, "private payload");
  const name = "<img src=x onerror=alert(1)> 私密.bin";
  const items = [await sanitizeFile(jpeg), {file: new File([content], name, {type: "application/octet-stream"})},
    {file: new File([], name)}];
  items[0].thumbnail = "/9j/2Q==";
  const {records, key, files} = await encrypt(items, "fixture password");
  assert.deepEqual(records.map(r => r.index), [0, 1, 2, 3, 4]);
  assert.equal(records[0].bytes.length, 512 * 1024 + 16);
  assert.equal(files.length, 3);
  assert.equal(files[0].thumbnail, items[0].thumbnail);
  const all = Buffer.concat(records.map(r => r.bytes));
  for (const str of [name, "sample.jpg", "image/jpeg", "private payload", "private comment", items[0].thumbnail]) {
    assert.equal(all.includes(Buffer.from(str)), false);
  }
  for (const i of [1, 2, 0]) {
    const file = items[i].file;
    assert.equal(files[i].name, file.name);
    assert.equal(files[i].mimeType, file.type);
    assert.equal(files[i].size, file.size);
    const own = records.filter(r => r.position === i);
    assert.equal(own.reduce((n, r) => n + r.bytes.length, 0), ciphertextSize(file));
    const result = await read(key, id, files[i], i, (member, index) => {
      assert.equal(member, ids[i]);
      return own[index].bytes;
    });
    assert.equal(hash(result), hash([JPEG, content, Buffer.alloc(0)][i]));
  }
});

test("rejects swapped equal-length members, wrong IDs, positions, bundles, damaged records and manifest tampering", async () => {
  const items = ["first", "other"].map(text => ({file: new File([text], "same.txt")}));
  const {records, key, files} = await encrypt(items);
  const [manifest, a, b] = records.map(r => r.bytes);
  await assert.rejects(openBundle(manifest, key, other), EncryptedFileError);
  manifest[3] ^= 1;
  await assert.rejects(openBundle(manifest, key, id), EncryptedFileError);
  for (const [bundle, file, position, bytes] of [
    [id, files[0], 0, b], [id, files[0], 1, a], [other, files[0], 0, a],
    [id, {...files[0], id: ids[1]}, 0, a], [id, files[0], 0, a.subarray(1)],
  ]) {
    await assert.rejects(read(key, bundle, file, position, () => bytes), EncryptedFileError);
  }
  a[0] ^= 1;
  await assert.rejects(read(key, id, files[0], 0, () => a), EncryptedFileError);
});

test("bundle chunk AAD independently binds bundle, member, position, size, index, count and final flag", async () => {
  const {key, records} = await encrypt([{file: new File(["abc"], "one")}, {file: new File([], "empty")}]);
  const iv = Buffer.alloc(12);
  iv.writeUInt32BE(1, 4);
  const fields = ["VaultDrop-v2", id, "member", ids[0], 0, 3, 0, 1, true];
  function decrypt(aad) {
    return crypto.subtle.decrypt({name: "AES-GCM", iv, additionalData: Buffer.from(JSON.stringify(aad))},
      key, records[1].bytes);
  }
  assert.equal(Buffer.from(await decrypt(fields)).toString(), "abc");
  for (const field of [1, 3, 4, 5, 6, 7, 8]) {
    const changed = fields.slice();
    changed[field] = field === 8 ? false : field < 4 ? other : fields[field] + 1;
    await assert.rejects(decrypt(changed), {name: "OperationError"});
  }
});

test("20-file limit, unique member IDs and no read-ahead during a pause", async () => {
  const empty = {file: new File([], "test")};
  assert.equal((await encrypt(Array(20).fill(empty))).files.length, 20);
  await assert.rejects(prepareBundle([empty], id, [ids[0]]));
  await assert.rejects(prepareBundle(Array(21).fill(empty), id, [...ids, other]));
  await assert.rejects(prepareBundle([empty, empty], id, [ids[0], ids[0]]));
  let reads = 0;
  const file = {size: 495_000_000, name: "large", type: "", slice(start, end) {
    reads++;
    assert.equal(end - start, CHUNK_BYTES);
    return new Blob([new Uint8Array(end - start)]);
  }};
  const {parts} = await prepareBundle([{file}, empty], id, ids.slice(0, 2));
  await parts.next();
  assert.equal(reads, 0);
  await parts.next();
  assert.equal(reads, 1);
  await parts.return();
});
