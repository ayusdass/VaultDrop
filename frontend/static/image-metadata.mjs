import {
  ascii, inspectExif, inspectIptc, inspectPngText, inspectXmp, METADATA_SCAN_BYTES,
} from "./metadata-fields.mjs";

const PNG_RENDER_CHUNKS = new Set([
  "IHDR", "PLTE", "IDAT", "IEND", "tRNS", "gAMA", "cHRM", "sRGB", "sBIT", "bKGD",
  "cICP", "mDCV", "cLLI", "acTL", "fcTL", "fdAT",
]);
const PNG_TEXT_CHUNKS = new Set(["tEXt", "zTXt", "iTXt"]);
const WEBP_IMAGE_CHUNKS = new Set(["ALPH", "VP8 ", "VP8L"]);
const JPEG_EXIF = "Exif\0\0";
const JPEG_XMP = "http://ns.adobe.com/xap/1.0/\0";
const JPEG_XMP_EXTENDED = "http://ns.adobe.com/xmp/extension/\0";

class ImageReader {
  constructor(blob, signal) {
    this.blob = blob;
    this.signal = signal;
    this.offset = 0;
    this.cache = new Uint8Array();
  }

  async read(offset, length) {
    this.signal?.throwIfAborted();
    if (offset < 0 || length < 0 || offset + length > this.blob.size) {
      throw new Error("Image data is incomplete.");
    }
    if (offset < this.offset || offset + length > this.offset + this.cache.length) {
      this.cache = new Uint8Array(await this.blob.slice(offset, offset + Math.max(65_536, length)).arrayBuffer());
      this.offset = offset;
    }
    return this.cache.subarray(offset - this.offset, offset - this.offset + length);
  }

  slice(start, end) {
    return this.blob.slice(start, end);
  }
}

function u32(bytes, offset, littleEndian = false) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset, littleEndian);
}

function hasPrefix(bytes, prefix) {
  return bytes.length >= prefix.length && ascii(bytes.subarray(0, prefix.length)) === prefix;
}

function imageDetails() {
  return {removed: new Set(), orientation: 1, colorProfile: false, animated: false};
}

function addExif(details, bytes) {
  const orientation = inspectExif(bytes, details.removed);
  if (details.orientation !== 1 && orientation !== 1 && details.orientation !== orientation) {
    throw new Error("The image has conflicting orientation tags.");
  }
  if (orientation !== 1) details.orientation = orientation;
}

async function nextJpegMarker(reader, offset, size) {
  let prefix = -1;
  while (offset < size) {
    const bytes = await reader.read(offset, Math.min(65_536, size - offset));
    let index = 0;
    while (index < bytes.length) {
      if (prefix < 0) {
        index = bytes.indexOf(0xff, index);
        if (index === -1) break;
        prefix = offset + index++;
      } else {
        const code = bytes[index++];
        if (code === 0xff) continue; // Repeated 0xff bytes can be marker padding.
        if (code !== 0 && (code < 0xd0 || code > 0xd7)) return prefix;
        prefix = -1; // Stuffed 0xff byte or a restart marker within the image scan.
      }
    }
    offset += bytes.length;
  }
  throw new Error("The JPEG has no end marker.");
}

async function stripJpeg(file, signal) {
  const reader = new ImageReader(file, signal);
  const details = imageDetails();
  const parts = [reader.slice(0, 2)];
  let offset = 2;
  let inScan = false;
  let seenScan = false;
  while (offset < file.size) {
    if (inScan) {
      const end = await nextJpegMarker(reader, offset, file.size);
      parts.push(reader.slice(offset, end));
      offset = end;
      inScan = false;
    }
    const start = offset;
    if ((await reader.read(offset++, 1))[0] !== 0xff) throw new Error("Invalid JPEG marker.");
    let marker;
    do {
      marker = (await reader.read(offset++, 1))[0];
    } while (marker === 0xff);

    if (marker === 0xd9 && seenScan) {
      parts.push(reader.slice(start, offset));
      if (offset < file.size) details.removed.add("Trailing file data");
      return {...details, blob: new Blob(parts, {type: "image/jpeg"})};
    }
    if (marker === 0x01) {
      parts.push(reader.slice(start, offset));
      continue;
    }
    if (marker === 0 || (marker >= 0xd0 && marker <= 0xd9)) throw new Error("Invalid JPEG marker.");

    const lengthBytes = await reader.read(offset, 2);
    const length = lengthBytes[0] * 256 + lengthBytes[1];
    const end = offset + length;
    if (length < 2 || end > file.size) throw new Error("Invalid JPEG segment length.");
    if ((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe) {
      const payload = await reader.read(offset + 2, length - 2);
      if (marker === 0xe0 && payload.length >= 14 && hasPrefix(payload, "JFIF\0")) {
        // JFIF signals the color convention. Rebuild it without its optional thumbnail.
        const markerBytes = new Uint8Array(18);
        markerBytes.set([0xff, 0xe0, 0, 16]);
        markerBytes.set(payload.subarray(0, 12), 4);
        parts.push(markerBytes);
        if (payload.length > 14 || payload[12] || payload[13]) details.removed.add("Embedded thumbnail");
      } else if (marker === 0xee && payload.length >= 12 && hasPrefix(payload, "Adobe") && payload[11] <= 2) {
        // Preserve the Adobe color transform used by many CMYK JPEGs.
        parts.push(new Uint8Array([255, 238, 0, 14, 65, 100, 111, 98, 101, 0, 100, 0, 0, 0, 0, payload[11]]));
        if (payload.length > 12) details.removed.add("JPEG application metadata (APP14)");
      } else if (marker === 0xe1 && hasPrefix(payload, JPEG_EXIF)) {
        addExif(details, payload);
      } else if (marker === 0xe1 && hasPrefix(payload, JPEG_XMP)) {
        inspectXmp(payload.subarray(JPEG_XMP.length), details.removed);
      } else if (marker === 0xe1 && hasPrefix(payload, JPEG_XMP_EXTENDED)) {
        inspectXmp(payload.subarray(JPEG_XMP_EXTENDED.length + 40), details.removed);
      } else if (marker === 0xe2 && hasPrefix(payload, "ICC_PROFILE\0")) {
        details.colorProfile = true;
        parts.push(reader.slice(start, end)); // Used only as a source for color conversion.
      } else if (marker === 0xed) {
        inspectIptc(payload, details.removed);
      } else if (marker === 0xe0 && hasPrefix(payload, "JFXX\0")) {
        details.removed.add("Embedded thumbnail");
      } else {
        details.removed.add(marker === 0xfe ? "Comment" : `JPEG application metadata (APP${marker - 0xe0})`);
      }
    } else {
      parts.push(reader.slice(start, end));
    }
    offset = end;
    if (marker === 0xda) inScan = seenScan = true;
  }
  throw new Error("The JPEG has no complete image scan.");
}

async function stripPng(file, signal) {
  const reader = new ImageReader(file, signal);
  const details = imageDetails();
  const parts = [reader.slice(0, 8)];
  let seenData = false;
  for (let offset = 8; offset + 12 <= file.size;) {
    const header = await reader.read(offset, 8);
    const length = u32(header, 0);
    const type = ascii(header.subarray(4));
    const end = offset + 12 + length;
    if (end > file.size || length > 0x7fffffff || !/^[A-Za-z]{4}$/.test(type)) {
      throw new Error("Invalid PNG chunk.");
    }
    if ((offset === 8) !== (type === "IHDR") || (type === "IHDR" && length !== 13)) {
      throw new Error("Invalid PNG image header.");
    }
    if (type === "IEND") {
      if (length || !seenData) throw new Error("The PNG has no complete image data.");
      parts.push(reader.slice(offset, end));
      if (end < file.size) details.removed.add("Trailing file data");
      return {...details, blob: new Blob(parts, {type: "image/png"})};
    }
    if (type === "IDAT") seenData = true;
    if (type === "acTL") details.animated = true;
    if (PNG_RENDER_CHUNKS.has(type) || type === "iCCP") {
      if (type === "iCCP") details.colorProfile = true;
      parts.push(reader.slice(offset, end));
    } else if (type === "eXIf" || PNG_TEXT_CHUNKS.has(type)) {
      const payload = await reader.read(offset + 8, Math.min(length, METADATA_SCAN_BYTES));
      if (type === "eXIf") addExif(details, payload);
      else await inspectPngText(type, payload, details.removed);
    } else if (type === "tIME") {
      details.removed.add("Modification timestamp");
    } else if (type === "pHYs") {
      details.removed.add("Pixel density");
    } else if (type[0] === type[0].toUpperCase()) {
      throw new Error("The PNG contains an unsupported critical chunk.");
    } else {
      details.removed.add(`PNG auxiliary data (${type})`);
    }
    offset = end;
  }
  throw new Error("The PNG has no end chunk.");
}

function riffChunk(type, parts) {
  const data = new Blob(parts);
  const header = new Uint8Array(8);
  header.set(new TextEncoder().encode(type));
  new DataView(header.buffer).setUint32(4, data.size, true);
  return new Blob(data.size % 2 ? [header, data, new Uint8Array(1)] : [header, data]);
}

async function webpChunks(reader, start, limit, details, nested = false) {
  const parts = [];
  let hasImage = false;
  for (let offset = start; offset < limit;) {
    if (offset + 8 > limit) throw new Error("The WebP chunk header is incomplete.");
    const header = await reader.read(offset, 8);
    const type = ascii(header.subarray(0, 4));
    const length = u32(header, 4, true);
    const end = offset + 8 + length + (length % 2);
    if (end > limit || !/^[\x20-\x7e]{4}$/.test(type)) throw new Error("Invalid WebP chunk.");

    if (WEBP_IMAGE_CHUNKS.has(type) || (!nested && (type === "ANIM" || type === "ICCP"))) {
      if (type === "ICCP") details.colorProfile = true;
      if (type === "ANIM") details.animated = true;
      if (type === "VP8 " || type === "VP8L") hasImage = true;
      parts.push(reader.slice(offset, end));
    } else if (!nested && type === "VP8X" && length === 10) {
      const extended = (await reader.read(offset + 8, length)).slice();
      extended[0] &= ~0x0c; // Exif and XMP are removed below.
      if (extended[0] & 0x02) details.animated = true;
      parts.push(riffChunk(type, [extended]));
    } else if (!nested && type === "ANMF" && length >= 16) {
      const frameStart = offset + 8;
      const frame = await webpChunks(reader, frameStart + 16, frameStart + length, details, true);
      parts.push(riffChunk(type, [reader.slice(frameStart, frameStart + 16), ...frame]));
      details.animated = true;
      hasImage = true;
    } else if (type === "EXIF" || type === "XMP ") {
      const payload = await reader.read(offset + 8, Math.min(length, METADATA_SCAN_BYTES));
      if (type === "EXIF" && !nested) addExif(details, payload);
      else if (type === "EXIF") inspectExif(payload, details.removed);
      else inspectXmp(payload, details.removed);
    } else {
      details.removed.add(`WebP auxiliary data (${type.trim()})`);
    }
    offset = end;
  }
  if (!hasImage) throw new Error("The WebP has no complete image data.");
  return parts;
}

async function stripWebp(file, signal) {
  const reader = new ImageReader(file, signal);
  const header = (await reader.read(0, 12)).slice();
  const details = imageDetails();
  const end = u32(header, 4, true) + 8;
  if (end < 12 || end > file.size) throw new Error("Invalid WebP container size.");
  const parts = await webpChunks(reader, 12, end, details);
  const size = parts.reduce((sum, part) => sum + part.size, 4);
  new DataView(header.buffer).setUint32(4, size, true);
  if (end < file.size) details.removed.add("Trailing file data");
  return {...details, blob: new Blob([header, ...parts], {type: "image/webp"})};
}

export async function stripImage(file, mimeType, signal) {
  if (mimeType === "image/jpeg") return stripJpeg(file, signal);
  if (mimeType === "image/png") return stripPng(file, signal);
  return stripWebp(file, signal);
}

export async function normalizeImage(blob, orientation, colorProfile) {
  const bitmap = await createImageBitmap(blob);
  try {
    const {width, height} = bitmap;
    const canvas = document.createElement("canvas");
    canvas.width = orientation > 4 ? height : width;
    canvas.height = orientation > 4 ? width : height;
    const context = canvas.getContext("2d", {colorSpace: colorProfile ? "display-p3" : "srgb"});
    if (!context) throw new Error("Could not preserve image appearance.");
    const transforms = [
      [1, 0, 0, 1, 0, 0], [-1, 0, 0, 1, width, 0], [-1, 0, 0, -1, width, height],
      [1, 0, 0, -1, 0, height], [0, 1, 1, 0, 0, 0], [0, 1, -1, 0, height, 0],
      [0, -1, -1, 0, height, width], [0, -1, 1, 0, 0, width],
    ];
    context.setTransform(...transforms[orientation - 1]);
    context.drawImage(bitmap, 0, 0);
    return await new Promise((resolve, reject) => {
      canvas.toBlob((result) => {
        if (result) resolve(result);
        else reject(new Error("Could not save the normalized image."));
      }, "image/png");
    });
  } finally {
    bitmap.close();
  }
}
