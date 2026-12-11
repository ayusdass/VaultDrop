import {CHUNK_BYTES, chunkCount, createShareKey, EncryptedFileError} from "./crypto.mjs";
import {detectViewType, MAX_FILES} from "./file-types.mjs";

const MANIFEST_BYTES = 512 * 1024;
const TAG_BYTES = 16;
const ID = /^[0-9a-f]{32}$/;
const encoder = new TextEncoder();

export function ciphertextSize(file) {
  return file.size + TAG_BYTES * chunkCount(file.size);
}

// A fresh, non-exportable AES key is used by exactly one bundle iterator.
// IV (0,0) belongs to its manifest. Member slots start at 1. The last word
// counts chunks within that slot, independent of the resumable wire cursor.
function params(bundleId, file = null, position = -1, index = 0) {
  const iv = new Uint8Array(12);
  const words = new DataView(iv.buffer);
  words.setUint32(4, position + 1);
  words.setUint32(8, index);
  const aad = ["VaultDrop-v2", bundleId];
  if (file) {
    const count = chunkCount(file.size);
    aad.push("member", file.id, position, file.size, index, count, index === count - 1);
  } else {
    aad.push("manifest");
  }
  return {name: "AES-GCM", iv, additionalData: encoder.encode(JSON.stringify(aad)), tagLength: 128};
}

// Make a small raster preview from the cleaned image. No source bytes or
// original metadata are copied. Unsupported decoders get a plain file card.
export async function thumbnail(file) {
  const type = await detectViewType(file);
  if (!type?.startsWith("image/")) return null;
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
    const scale = Math.min(1, 144 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.72, 0.45]) {
      const data = canvas.toDataURL("image/jpeg", quality);
      if (data.startsWith("data:image/jpeg;base64,") && data.length <= 16384) return data.split(",")[1];
    }
  } catch {
    // A failed thumbnail must never substitute an uncleaned file.
  } finally {
    bitmap?.close();
  }
  return null;
}

function validate(manifest) {
  const files = manifest?.files;
  if (!Array.isArray(files) || files.length !== manifest.count || files.length < 2 || files.length > MAX_FILES) {
    throw new Error("Invalid member count.");
  }
  const ids = new Set();
  for (const file of files) {
    if (typeof file?.id !== "string" || !ID.test(file.id) || ids.has(file.id) ||
        typeof file.name !== "string" || !file.name || file.name.length > 4096 ||
        typeof file.mimeType !== "string" || file.mimeType.length > 255 ||
        !Number.isSafeInteger(file.size) || file.size < 0 || chunkCount(file.size) > 0xffffffff ||
        (file.thumbnail !== null && (typeof file.thumbnail !== "string" || file.thumbnail.length > 16384 || file.thumbnail.length % 4 !== 0 ||
          !/^\/9j\/[A-Za-z0-9+/]*={0,2}$/.test(file.thumbnail)))) {
      throw new Error("Invalid member details.");
    }
    ids.add(file.id);
  }
}

export async function prepareBundle(items, bundleId, ids, password) {
  if (!ID.test(bundleId) || !Array.isArray(ids) || ids.length !== items.length) throw new Error("Invalid bundle.");
  const files = items.map(({file, thumbnail}, index) => ({
    id: ids[index], name: file.name, size: file.size, mimeType: file.type, thumbnail: thumbnail ?? null,
  }));
  const manifest = {count: files.length, files};
  validate(manifest);
  const json = encoder.encode(JSON.stringify(manifest));
  if (json.length > MANIFEST_BYTES - 4) throw new Error("Bundle metadata is too large.");
  const padded = new Uint8Array(MANIFEST_BYTES);
  new DataView(padded.buffer).setUint32(0, json.length);
  padded.set(json, 4);
  const {key, fragment} = await createShareKey(password);

  async function* encryptParts() {
    const encrypted = await crypto.subtle.encrypt(params(bundleId), key, padded);
    yield {index: 0, body: new Blob([encrypted]), plainBytes: 0};
    let cursor = 1;
    for (const [position, {file}] of items.entries()) {
      for (let index = 0; index < chunkCount(file.size); index++) {
        const start = index * CHUNK_BYTES;
        const bytes = await file.slice(start, start + CHUNK_BYTES).arrayBuffer();
        const record = await crypto.subtle.encrypt(params(bundleId, files[position], position, index), key, bytes);
        yield {index: cursor++, body: new Blob([record]), plainBytes: bytes.byteLength, position, start};
      }
    }
  }
  return {fragment, parts: encryptParts()};
}

export async function openBundle(ciphertext, key, bundleId) {
  try {
    if (ciphertext.byteLength !== MANIFEST_BYTES + TAG_BYTES || !ID.test(bundleId)) throw new Error();
    const bytes = await crypto.subtle.decrypt(params(bundleId), key, ciphertext);
    const length = new DataView(bytes).getUint32(0);
    const manifest = JSON.parse(new TextDecoder("utf-8", {fatal: true}).decode(new Uint8Array(bytes, 4, length)));
    validate(manifest);
    return manifest.files;
  } catch (cause) {
    throw new EncryptedFileError("Could not authenticate the file list.", {cause});
  }
}

export async function* decryptMember(key, bundleId, file, position, fetchPart) {
  for (let index = 0; index < chunkCount(file.size); index++) {
    const record = await fetchPart(file.id, index);
    const expected = Math.min(CHUNK_BYTES, file.size - CHUNK_BYTES * index);
    if (record.byteLength !== expected + TAG_BYTES) throw new EncryptedFileError("Incomplete encrypted part.");
    try {
      yield await crypto.subtle.decrypt(params(bundleId, file, position, index), key, record);
    } catch (cause) {
      throw new EncryptedFileError("Could not authenticate this file.", {cause});
    }
  }
}
