import {decodeFragmentBytes, encodeFragmentBytes, isPasswordLink, unwrapFileKey, wrapFileKey} from "./password.mjs";
import {NOTE_MAX_BYTES, NOTE_TYPE, normalizeRecipient, VIEW_MAX_BYTES, VIEW_TYPES} from "./file-types.mjs";

// This framing is shared with backend/envelope.py. Integers are big-endian.
const MAGIC = new Uint8Array([0x56, 0x44, 0x50, 1]);
const HEADER_BYTES = 20;
const IV_PREFIX_OFFSET = 12;
const KEY_BYTES = 32;
const TAG_BYTES = 16;
const MANIFEST_BYTES = 4096;
export const CHUNK_BYTES = 5_000_000;
const MANIFEST = 0;
const DATA = 1;

export function chunkCount(size) {
  return Math.max(1, Math.ceil(size / CHUNK_BYTES));
}

function makeHeader(size) {
  const header = new Uint8Array(HEADER_BYTES);
  header.set(MAGIC);
  new DataView(header.buffer).setBigUint64(4, BigInt(size));
  crypto.getRandomValues(header.subarray(IV_PREFIX_OFFSET));
  return header;
}

function readSize(header) {
  if (!MAGIC.every((byte, index) => header[index] === byte)) {
    throw new Error("Unsupported encrypted file format.");
  }
  const size = Number(new DataView(header.buffer).getBigUint64(4));
  if (!Number.isSafeInteger(size)) throw new Error("Invalid encrypted file size.");
  return size;
}

function recordParams(header, kind, index, total, final) {
  // A fresh key is created for every file. The manifest uses counter 0, and
  // data records use counters 1 through total, so no IV can repeat for that key.
  const iv = new Uint8Array(12);
  iv.set(header.subarray(IV_PREFIX_OFFSET));
  new DataView(iv.buffer).setUint32(8, kind === MANIFEST ? 0 : index + 1);

  const aad = new Uint8Array(HEADER_BYTES + 10);
  aad.set(header);
  aad[HEADER_BYTES] = kind;
  const fields = new DataView(aad.buffer, HEADER_BYTES + 1);
  fields.setUint32(0, index);
  fields.setUint32(4, total);
  fields.setUint8(8, final ? 1 : 0);
  return {name: "AES-GCM", iv, additionalData: aad, tagLength: TAG_BYTES * 8};
}

export async function importShareKey(fragment, password) {
  if (!fragment.startsWith("#")) throw new Error("Invalid share link.");
  const bytes = isPasswordLink(fragment)
    ? await unwrapFileKey(fragment, password)
    : decodeFragmentBytes(fragment.slice(1), KEY_BYTES);
  try {
    return await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["decrypt"]);
  } finally {
    bytes.fill(0);
  }
}

function makeManifest(file, {viewOnly = false, recipientLabel, note = false} = {}) {
  const details = {name: file.name, mimeType: file.type};
  if (note) {
    if (viewOnly || file.type !== NOTE_TYPE || file.size > NOTE_MAX_BYTES) throw new Error("Invalid secret note.");
    details.note = true;
  }
  if (viewOnly) {
    if (!VIEW_TYPES.has(file.type) || file.size > VIEW_MAX_BYTES) throw new Error("File cannot use view-only mode.");
    Object.assign(details, {viewOnly: true, recipientLabel: normalizeRecipient(recipientLabel)});
  }
  const metadata = new TextEncoder().encode(JSON.stringify(details));
  if (metadata.byteLength > MANIFEST_BYTES - 2) throw new Error("File metadata is too long.");

  // Fixed-size padding keeps the length of the filename and type private.
  const manifest = new Uint8Array(MANIFEST_BYTES);
  new DataView(manifest.buffer).setUint16(0, metadata.byteLength);
  manifest.set(metadata, 2);
  return manifest;
}

function readManifest(manifest) {
  const length = new DataView(manifest).getUint16(0);
  if (length > MANIFEST_BYTES - 2) throw new Error("Invalid manifest length.");
  const json = new TextDecoder("utf-8", {fatal: true}).decode(new Uint8Array(manifest, 2, length));
  const metadata = JSON.parse(json);
  if (typeof metadata?.name !== "string" || typeof metadata.mimeType !== "string") {
    throw new Error("Invalid file metadata.");
  }
  const details = {name: metadata.name, mimeType: metadata.mimeType};
  if (metadata.note === true) {
    if (metadata.mimeType !== NOTE_TYPE || metadata.viewOnly !== undefined || metadata.recipientLabel !== undefined) {
      throw new Error("Invalid secret note.");
    }
    return {...details, note: true};
  }
  if (metadata.note !== undefined) throw new Error("Invalid file delivery mode.");
  if (metadata.viewOnly === true) {
    if (!VIEW_TYPES.has(metadata.mimeType)) throw new Error("Invalid view-only file type.");
    return {...details, viewOnly: true, recipientLabel: normalizeRecipient(metadata.recipientLabel)};
  }
  if (metadata.viewOnly !== undefined || metadata.recipientLabel !== undefined) {
    throw new Error("Invalid file delivery mode.");
  }
  return details;
}

export async function createShareKey(password) {
  const rawKey = crypto.getRandomValues(new Uint8Array(KEY_BYTES));
  let fragment;
  let key;
  try {
    fragment = password ? await wrapFileKey(rawKey, password) : "#" + encodeFragmentBytes(rawKey);
    key = await crypto.subtle.importKey("raw", rawKey, "AES-GCM", false, ["encrypt"]);
  } finally {
    rawKey.fill(0);
  }
  return {key, fragment};
}

export async function prepareUpload(file, options = {}) {
  const manifest = makeManifest(file, options);
  const {key, fragment} = await createShareKey(options.password);
  const header = makeHeader(file.size);
  const total = chunkCount(file.size);

  // Create one iterator per key. A retry sends the same encrypted bytes from
  // the yielded part and never reruns encryption with an already-used IV.
  async function* encryptParts() {
    const encryptedManifest = await crypto.subtle.encrypt(
      recordParams(header, MANIFEST, 0, total, false), key, manifest,
    );
    yield {index: 0, body: new Blob([header, encryptedManifest]), plainBytes: 0};

    for (let index = 0; index < total; index += 1) {
      const start = index * CHUNK_BYTES;
      const plaintext = await file.slice(start, start + CHUNK_BYTES).arrayBuffer();
      const encrypted = await crypto.subtle.encrypt(
        recordParams(header, DATA, index, total, index === total - 1), key, plaintext,
      );
      yield {index: index + 1, body: new Blob([encrypted]), plainBytes: plaintext.byteLength};
    }
  }

  return {fragment, parts: encryptParts()};
}

export class EncryptedFileError extends Error {}

export async function openEncryptedFile(stream, key) {
  const reader = stream.getReader();
  let leftover = new Uint8Array();
  let released = false;

  async function release(complete = false) {
    if (released) return;
    released = true;
    if (!complete) await reader.cancel().catch(() => {});
    reader.releaseLock();
    leftover = new Uint8Array();
  }

  async function nextBytes() {
    while (leftover.length === 0) {
      const {value, done} = await reader.read();
      if (done) return false;
      leftover = value;
    }
    return true;
  }

  async function readExactly(length) {
    const bytes = new Uint8Array(length);
    let offset = 0;
    while (offset < length) {
      if (!(await nextBytes())) throw new EncryptedFileError("Encrypted file is incomplete.");
      const count = Math.min(length - offset, leftover.length);
      bytes.set(leftover.subarray(0, count), offset);
      leftover = leftover.subarray(count);
      offset += count;
    }
    return bytes;
  }

  function downloadError(error) {
    return error instanceof EncryptedFileError
      ? error
      : new EncryptedFileError("Encrypted file could not be authenticated or read.", {cause: error});
  }

  try {
    const header = await readExactly(HEADER_BYTES);
    const size = readSize(header);
    const total = chunkCount(size);
    const manifest = await crypto.subtle.decrypt(
      recordParams(header, MANIFEST, 0, total, false), key, await readExactly(MANIFEST_BYTES + TAG_BYTES),
    );
    const metadata = readManifest(manifest);
    if (metadata.note && size > NOTE_MAX_BYTES) throw new EncryptedFileError("Secret note is too large.");

    async function* chunks() {
      let complete = false;
      try {
        for (let index = 0; index < total; index += 1) {
          const length = Math.min(CHUNK_BYTES, size - index * CHUNK_BYTES);
          yield await crypto.subtle.decrypt(
            recordParams(header, DATA, index, total, index === total - 1), key,
            await readExactly(length + TAG_BYTES),
          );
        }
        if (await nextBytes()) throw new EncryptedFileError("Encrypted file has extra bytes.");
        complete = true;
      } catch (error) {
        throw downloadError(error);
      } finally {
        await release(complete);
      }
    }

    return {metadata, size, chunks: chunks(), discard: release};
  } catch (error) {
    await release();
    throw downloadError(error);
  }
}
