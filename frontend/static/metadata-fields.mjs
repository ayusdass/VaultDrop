// Report field names only. Removed coordinates, names and other values never enter the UI.
const LABELS = new Map([
  ["author", "Author name"], ["artist", "Author name"], ["creator", "Creator"],
  ["creatortool", "Creator tool"], ["producer", "Producer"], ["software", "Software"],
  ["title", "Title"], ["subject", "Subject"], ["description", "Description"],
  ["keywords", "Keywords"], ["comment", "Comment"], ["copyright", "Copyright"],
  ["make", "Camera manufacturer"], ["model", "Camera model"], ["lensmodel", "Lens model"],
  ["serialnumber", "Device serial number"], ["bodyserialnumber", "Device serial number"],
  ["creationdate", "Creation timestamp"], ["creationtime", "Creation timestamp"],
  ["createdate", "Creation timestamp"], ["datetimeoriginal", "Capture timestamp"],
  ["datecreated", "Capture timestamp"], ["datetimedigitized", "Digitization timestamp"],
  ["moddate", "Modification timestamp"], ["modifydate", "Modification timestamp"],
  ["metadatadate", "Metadata timestamp"], ["date", "Timestamp"],
  ["gpslatitude", "GPS location"], ["gpslongitude", "GPS location"], ["gpsaltitude", "GPS location"],
  ["city", "Location"], ["location", "Location"], ["country", "Location"],
  ["rating", "Rating"], ["documentid", "Document identifier"], ["instanceid", "Document identifier"],
]);

export const METADATA_SCAN_BYTES = 256 * 1024;
const utf8 = new TextDecoder();
const latin = new TextDecoder("windows-1252");

export function ascii(bytes) {
  return String.fromCharCode(...bytes);
}

export function textLabel(key) {
  return LABELS.get(key.toLowerCase().replace(/[^a-z]/g, ""));
}

export function inspectXmp(bytes, removed) {
  removed.add("XMP metadata");
  const input = bytes.subarray(0, METADATA_SCAN_BYTES);
  let decoder = utf8;
  if ((input[0] === 255 && input[1] === 254) || (input[0] === 60 && input[1] === 0)) {
    decoder = new TextDecoder("utf-16le");
  } else if ((input[0] === 254 && input[1] === 255) || (input[0] === 0 && input[1] === 60)) {
    decoder = new TextDecoder("utf-16be");
  }

  // Inspect XML element and attribute names, never values. Field reporting is
  // best effort; the entire XMP packet is removed even if it cannot be parsed.
  function report(qualified) {
    const [prefix, field] = qualified.split(":");
    if (!field || ["rdf", "xmlns", "xml", "x", "xmpmeta"].includes(prefix.toLowerCase())) return;
    const label = textLabel(field);
    if (label) removed.add(label);
  }
  const xml = decoder.decode(input).replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/g, "");
  for (const [, tag, attributes] of xml.matchAll(/<([A-Za-z_][\w.:-]*)((?:[^<>"']|"[^"]*"|'[^']*')*)>/g)) {
    report(tag);
    for (const [, attribute] of attributes.matchAll(/\s+([A-Za-z_][\w.:-]*)\s*=\s*(?:"[^"]*"|'[^']*')/g)) {
      report(attribute);
    }
  }
}

const EXIF_FIELDS = new Map([
  [0x010e, "Description"], [0x010f, "Camera manufacturer"], [0x0110, "Camera model"],
  [0x0131, "Software"], [0x0132, "Modification timestamp"], [0x013b, "Author name"],
  [0x8298, "Copyright"], [0x9003, "Capture timestamp"], [0x9004, "Digitization timestamp"],
  [0x9010, "Timestamp time zone"], [0x9011, "Timestamp time zone"], [0x9012, "Timestamp time zone"],
  [0x927c, "Camera maker notes"], [0x9286, "Comment"], [0xa420, "Image identifier"],
  [0xa430, "Camera owner name"], [0xa431, "Device serial number"], [0xa433, "Lens manufacturer"],
  [0xa434, "Lens model"], [0xa435, "Lens serial number"], [0x0201, "Embedded thumbnail"],
  [0x9c9b, "Title"], [0x9c9c, "Comment"], [0x9c9d, "Author name"],
  [0x9c9e, "Keywords"], [0x9c9f, "Subject"],
]);

export function inspectExif(bytes, removed) {
  removed.add("EXIF metadata");
  if (bytes.length >= 6 && ascii(bytes.subarray(0, 6)) === "Exif\0\0") bytes = bytes.subarray(6);
  if (bytes.length < 8) return 1;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const order = view.getUint16(0);
  if (order !== 0x4949 && order !== 0x4d4d) return 1;
  const little = order === 0x4949;
  const u16 = (offset) => view.getUint16(offset, little);
  const u32 = (offset) => view.getUint32(offset, little);
  if (u16(2) !== 42) return 1;

  let orientation = 1;
  const pending = [{offset: u32(4), type: "main"}];
  const visited = new Set();
  for (let scan = 0; scan < pending.length && scan < 64; scan += 1) {
    const {offset, type} = pending[scan];
    if (offset < 8 || offset + 2 > bytes.length || visited.has(offset)) continue;
    visited.add(offset);
    const count = u16(offset);
    const end = offset + 2 + count * 12;
    if (end + 4 > bytes.length) continue;
    for (let field = offset + 2; field < end; field += 12) {
      const tag = u16(field);
      if (u32(field + 4) === 0) continue;
      if (type === "gps") {
        if ((tag >= 1 && tag <= 6) || (tag >= 0x13 && tag <= 0x1a)) removed.add("GPS location");
        if (tag === 7 || tag === 0x1d) removed.add("GPS timestamp");
      } else {
        const label = EXIF_FIELDS.get(tag);
        if (label) removed.add(label);
        if (tag === 0x8769 || tag === 0xa005 || tag === 0x8825) {
          pending.push({offset: u32(field + 8), type: tag === 0x8825 ? "gps" : "details"});
        }
        if (tag === 0x0112 && type === "main" && u16(field + 2) === 3) {
          const rotation = u16(field + 8);
          if (rotation >= 1 && rotation <= 8) {
            orientation = rotation;
            removed.add("Image orientation tag");
          }
        }
      }
    }
    if (type === "main" || type === "thumbnail") {
      pending.push({offset: u32(end), type: "thumbnail"});
    }
  }
  return orientation;
}

export function inspectIptc(bytes, removed) {
  removed.add("Photoshop/IPTC metadata");
  const labels = new Map([
    [5, "Title"], [25, "Keywords"], [55, "Capture timestamp"], [60, "Capture timestamp"],
    [80, "Author name"], [85, "Author title"], [90, "Location"], [92, "Location"],
    [95, "Location"], [100, "Location"], [101, "Location"], [116, "Copyright"],
    [120, "Description"], [122, "Caption writer"],
  ]);
  for (let offset = 0; offset + 5 <= bytes.length; offset += 1) {
    if (bytes[offset] !== 0x1c || bytes[offset + 1] !== 2) continue;
    const length = bytes[offset + 3] * 256 + bytes[offset + 4];
    if (length === 0 || length > bytes.length - offset - 5) continue;
    const label = labels.get(bytes[offset + 2]);
    if (label) removed.add(label);
    offset += 4 + length;
  }
}

export async function inflateMetadata(bytes) {
  if (typeof DecompressionStream !== "function") return new Uint8Array();
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate")).getReader();
  const output = new Uint8Array(METADATA_SCAN_BYTES);
  let offset = 0;
  try {
    while (offset < output.length) {
      const {done, value} = await reader.read();
      if (done) break;
      const chunk = value.subarray(0, output.length - offset);
      output.set(chunk, offset);
      offset += chunk.length;
    }
  } catch {
    // Malformed text does not prevent removal of the enclosing metadata chunk.
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return output.subarray(0, offset);
}

export async function inspectPngText(type, bytes, removed) {
  const separator = bytes.indexOf(0);
  if (separator < 1 || separator > 79 ||
      bytes.subarray(0, separator).some((byte) => byte < 32 || (byte > 126 && byte < 161))) {
    removed.add("PNG text metadata");
    return;
  }
  const key = latin.decode(bytes.subarray(0, separator));
  if (key.toLowerCase() === "xml:com.adobe.xmp") {
    removed.add("XMP metadata");
    let xml = bytes.subarray(separator + 1);
    if (type === "iTXt") {
      const compressed = xml[0] === 1;
      const languageEnd = xml.indexOf(0, 2);
      const translationEnd = languageEnd < 0 ? -1 : xml.indexOf(0, languageEnd + 1);
      if (translationEnd < 0) return;
      xml = xml.subarray(translationEnd + 1);
      if (compressed) xml = await inflateMetadata(xml);
    } else if (type === "zTXt") {
      xml = await inflateMetadata(xml.subarray(1));
    }
    inspectXmp(xml, removed);
    return;
  }
  const label = textLabel(key);
  removed.add(label ?? `PNG text field (${key})`);
}
