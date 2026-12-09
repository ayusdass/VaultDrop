// Generated from a 4 × 3 image of colored pixels. Test data only.
export const JPEG = Buffer.from("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wgARCAADAAQDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAVAQEBAAAAAAAAAAAAAAAAAAAGB//aAAwDAQACEAMQAAABqwjj/wD/xAAVEAEBAAAAAAAAAAAAAAAAAAADBf/aAAgBAQABBQKMZlM//8QAHBEAAgICAwAAAAAAAAAAAAAAAQIDBAAFBkFS/9oACAEDAQE/AeUWp03t1VcgCaXs+2z/xAAbEQABBAMAAAAAAAAAAAAAAAACAQQFEQBC0f/aAAgBAgEBPwF5DxxODJW4Xa6jzP/EABoQAQEAAgMAAAAAAAAAAAAAAAECAAMxMlH/2gAIAQEABj8C0ROqEB7SU8+uf//EABgQAQEAAwAAAAAAAAAAAAAAAAERACEx/9oACAEBAAE/IZRJHuLui5//2gAMAwEAAgADAAAAEAf/xAAYEQEAAwEAAAAAAAAAAAAAAAABABEhMf/aAAgBAwEBPxAd8AAABAA0AYBwn//EABgRAQADAQAAAAAAAAAAAAAAAAEAITFB/9oACAECAQE/EF9UyrKqqrpW16z/xAAXEAEBAQEAAAAAAAAAAAAAAAABEQAh/9oACAEBAAE/EL3AwdVD1LKsIEAN/9k=", "base64");
export const WEBP = Buffer.from("UklGRlAAAABXRUJQVlA4TEQAAAAvA4AAAF9gkG2kns350xzGG7yGQbaRinX+FIdxT/AEghB55f8iD8x/8A/CE3C9YBYOWgbIAkxkp7A/hRRSSDai/8FyCw==", "base64");
export const ANIMATED_WEBP = Buffer.from("UklGRvwAAABXRUJQVlA4WAoAAAACAAAAAwAAAgAAQU5JTQYAAAAAAAAAAABBTk1GYgAAAAAAAAAAAAMAAAIAAHgAAAJWUDhMSgAAAC8DgAAAX2AYgJqLoHDyfw0ng2kQZNvUYBr3pziWQYBpyiCNG9yfIoyfYPMf4AwrQHsjfeCclQp4BoJs26jDiOZwiitc4RH9j+IXQU5NRmYAAAAAAAAAAAADAAACAAC0AAAAVlA4TE0AAAAvA4AAAF9gGICai6Bw8n8NJ4NpEGTb1GAa96c4lkGAacogjRvcnyKMn2DzH+AMK0B7I33gnJUKeAaFbCRB+4ksxKmewikcakT/o/uZAwA=", "base64");

export function exif(orientation = 1) {
  const tiff = Buffer.alloc(242);
  tiff.write("II", 0, "ascii");
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4);
  function field(offset, tag, type, count, value) {
    tiff.writeUInt16LE(tag, offset);
    tiff.writeUInt16LE(type, offset + 2);
    tiff.writeUInt32LE(count, offset + 4);
    tiff.writeUInt32LE(value, offset + 8);
  }
  const model = "VaultDrop Camera Secret\0";
  const timestamp = "2026:12:01 08:15:00\0";
  tiff.writeUInt16LE(4, 8);
  field(10, 0x0110, 2, model.length, 64);
  field(22, 0x0112, 3, 1, orientation);
  field(34, 0x8769, 4, 1, 96);
  field(46, 0x8825, 4, 1, 120);
  tiff.write(model, 64, "ascii");
  tiff.writeUInt16LE(1, 96);
  field(98, 0x9003, 2, timestamp.length, 208);
  tiff.write(timestamp, 208, "ascii");
  tiff.writeUInt16LE(2, 120);
  field(122, 2, 5, 3, 160);
  field(134, 4, 5, 3, 184);
  for (let offset = 160; offset < 208; offset += 8) {
    tiff.writeUInt32LE(1, offset);
    tiff.writeUInt32LE(1, offset + 4);
  }
  return tiff;
}

export const XMP = Buffer.from(
  '<x:xmpmeta xmlns:x="adobe:ns:meta/" xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" ' +
  'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/">' +
  '<rdf:RDF><rdf:Description xmp:CreateDate="2026-12-01T08:15:00Z">' +
  '<dc:creator>Fixture XMP Secret</dc:creator></rdf:Description></rdf:RDF></x:xmpmeta>',
);

export function jpegSegment(marker, bytes) {
  const header = Buffer.from([0xff, marker, 0, 0]);
  header.writeUInt16BE(bytes.length + 2, 2);
  return Buffer.concat([header, bytes]);
}

export function riffChunk(type, bytes) {
  const header = Buffer.alloc(8);
  header.write(type, 0, "ascii");
  header.writeUInt32LE(bytes.length, 4);
  return Buffer.concat([header, bytes, Buffer.alloc(bytes.length % 2)]);
}

export function webp(chunks) {
  const head = Buffer.from("RIFF0000WEBP");
  head.writeUInt32LE(4 + chunks.reduce((size, part) => size + part.length, 0), 4);
  return Buffer.concat([head, ...chunks]);
}
