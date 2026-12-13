import {ascii} from "./metadata-fields.mjs";

export const MAX_FILES = 20;
export const PDF_TYPE = "application/pdf";
export const VIEW_MAX_BYTES = 32 * 1024 * 1024;
export const NOTE_MAX_CHARS = 10_000;
// UTF-8 uses at most 4 bytes for one character.
export const NOTE_MAX_BYTES = NOTE_MAX_CHARS * 4;
export const NOTE_TYPE = "text/plain";
export const VIEW_TYPES = new Set([
  PDF_TYPE, "image/jpeg", "image/png", "image/webp", "image/gif", "image/bmp", "image/avif",
]);

function sanitizableType(header) {
  if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) return "image/jpeg";
  if (ascii(header.subarray(0, 8)) === "\x89PNG\r\n\x1a\n") return "image/png";
  if (ascii(header.subarray(0, 4)) === "RIFF" && ascii(header.subarray(8, 12)) === "WEBP") return "image/webp";
  if (/(?:^|[\r\n])%PDF-\d\.\d(?=[\r\n]|$)/.test(ascii(header))) return PDF_TYPE;
  return null;
}

async function readHeader(file) {
  return new Uint8Array(await file.slice(0, 1024).arrayBuffer());
}

export async function detectSanitizableType(file) {
  return sanitizableType(await readHeader(file));
}

export async function detectViewType(file) {
  const header = await readHeader(file);
  const regular = sanitizableType(header);
  if (regular) return regular;
  const signature = ascii(header.subarray(0, 6));
  if (header.length >= 13 && (signature === "GIF87a" || signature === "GIF89a")) return "image/gif";
  if (header.length >= 26 && signature.startsWith("BM")) {
    const fields = new DataView(header.buffer);
    const dibSize = fields.getUint32(14, true);
    const pixels = fields.getUint32(10, true);
    if ([12, 40, 52, 56, 64, 108, 124].includes(dibSize) &&
        pixels >= 14 + dibSize && pixels < file.size) return "image/bmp";
  }
  if (header.length >= 16 && ascii(header.subarray(4, 8)) === "ftyp") {
    const end = Math.min(header.length, new DataView(header.buffer).getUint32(0));
    for (let offset = 8; offset + 4 <= end; offset += 4) {
      if (offset === 12) continue; // Minor version, not a brand.
      const brand = ascii(header.subarray(offset, offset + 4));
      if (brand === "avif" || brand === "avis") return "image/avif";
    }
  }
  return null;
}

export function normalizeRecipient(value) {
  if (typeof value !== "string") throw new Error("Enter a recipient name or email.");
  const label = value.trim().normalize("NFC");
  if (label.length > 80 || !/[\p{L}\p{N}\p{P}\p{S}]/u.test(label) ||
      /[\p{Cc}\p{Bidi_Control}]/u.test(label)) {
    throw new Error("Enter a recipient name or email of up to 80 characters.");
  }
  return label;
}
