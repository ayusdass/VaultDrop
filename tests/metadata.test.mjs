import assert from "node:assert/strict";
import {File} from "node:buffer";
import {test} from "node:test";
import {deflateSync} from "node:zlib";
import {sanitizeFile} from "../frontend/static/metadata.mjs";
import {stripPdf} from "../frontend/static/pdf-metadata.mjs";
import pdfLib from "../frontend/static/vendor/pdf-lib-1.17.1.min.js";
import {ANIMATED_WEBP, JPEG, WEBP, XMP, exif, jpegSegment, riffChunk, webp} from "./metadata-fixtures.mjs";

function file(data, name, type) {
  return new File([data], name, {type});
}

async function bytes(result) {
  return Buffer.from(await result.file.arrayBuffer());
}

function crc32(data) {
  let value = 0xffffffff;
  for (const byte of data) {
    value ^= byte;
    for (let bit = 0; bit < 8; bit += 1) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  }
  return (value ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const content = Buffer.concat([Buffer.from(type), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const check = Buffer.alloc(4);
  check.writeUInt32BE(crc32(content));
  return Buffer.concat([length, content, check]);
}

test("checks an image by signature and removes JPEG EXIF, XMP, IPTC and comments across scans", async () => {
  const withMetadata = [
    jpegSegment(0xe1, Buffer.concat([Buffer.from("Exif\0\0"), exif()])),
    jpegSegment(0xe1, Buffer.concat([Buffer.from("http://ns.adobe.com/xap/1.0/\0"), XMP])),
    jpegSegment(0xed, Buffer.concat([Buffer.from("Photoshop 3.0\0"), Buffer.from([0x1c, 2, 80, 0, 4]), Buffer.from("IIM!")]))
  ];
  const firstScan = JPEG.indexOf(Buffer.from([0xff, 0xda]));
  const nextTable = JPEG.indexOf(Buffer.from([0xff, 0xc4]), firstScan + 2);
  assert.ok(firstScan > 0 && nextTable > firstScan);
  const source = Buffer.concat([
    JPEG.subarray(0, 2), ...withMetadata, JPEG.subarray(2, nextTable),
    jpegSegment(0xfe, Buffer.from("Comment Secret")), JPEG.subarray(nextTable), Buffer.from("Trailing Secret"),
  ]);
  const result = await sanitizeFile(file(source, "disguised.bin", "application/octet-stream"));
  assert.equal(result.file.type, "image/jpeg");
  assert.ok(result.checked);
  assert.deepEqual(await bytes(result), JPEG); // Independent fixture with the exact original image scans.
  for (const category of ["Camera model", "GPS location", "Capture timestamp", "Creator", "Author name", "Comment", "Trailing file data"]) {
    assert.ok(result.removed.includes(category), category);
  }
  assert.ok(!result.removed.includes("Description")); // rdf:Description is a container, not a field.
});

test("strips PNG eXIf, text, compressed XMP, timestamps and private chunks while keeping pixel chunks verbatim", async () => {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(2, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 6;
  const prefix = [
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", header),
    pngChunk("sRGB", Buffer.from([0])),
  ];
  const pixelData = pngChunk("IDAT", deflateSync(Buffer.from([0, 255, 0, 0, 255, 0, 255, 0, 127])));
  const end = pngChunk("IEND", Buffer.alloc(0));
  const input = Buffer.concat([
    ...prefix,
    pngChunk("eXIf", exif()),
    pngChunk("tEXt", Buffer.from("Author\0PNG Secret Author")),
    pngChunk("tEXt", Buffer.from("Custom Label\0PNG Secret Value")),
    pngChunk("zTXt", Buffer.concat([Buffer.from("Description\0\0"), deflateSync(Buffer.from("Compressed Secret"))])),
    pngChunk("iTXt", Buffer.concat([Buffer.from("XML:com.adobe.xmp\0\x01\0\0\0"), deflateSync(XMP)])),
    pixelData,
    pngChunk("tIME", Buffer.from([7, 234, 12, 1, 8, 15, 0])),
    pngChunk("vpAg", Buffer.from("Private PNG Secret")),
    end,
  ]);
  const result = await sanitizeFile(file(input, "metadata.png", "image/png"));
  assert.deepEqual(await bytes(result), Buffer.concat([...prefix, pixelData, end]));
  for (const label of ["GPS location", "Camera model", "Author name", "Description", "Creator", "Creation timestamp", "Modification timestamp", "PNG auxiliary data (vpAg)"]) {
    assert.ok(result.removed.includes(label), label);
  }
  assert.ok(result.removed.includes("PNG text field (Custom Label)"));
});

test("removes WebP metadata and flags without altering lossless pixels or animation frames", async () => {
  const extended = Buffer.from([0x0c, 0, 0, 0, 3, 0, 0, 2, 0, 0]);
  const input = webp([riffChunk("VP8X", extended), WEBP.subarray(12), riffChunk("EXIF", exif()), riffChunk("XMP ", XMP)]);
  const result = await sanitizeFile(file(input, "metadata.webp", "image/webp"));
  extended[0] = 0;
  assert.deepEqual(await bytes(result), webp([riffChunk("VP8X", extended), WEBP.subarray(12)]));
  assert.ok(result.removed.includes("GPS location"));
  assert.ok(result.removed.includes("Creator"));

  const frames = Buffer.from(ANIMATED_WEBP.subarray(12));
  assert.equal(frames.toString("ascii", 0, 4), "VP8X");
  frames[8] |= 0x04;
  const animation = await sanitizeFile(file(webp([frames, riffChunk("XMP ", XMP)]), "animation.webp", "image/webp"));
  assert.deepEqual(await bytes(animation), ANIMATED_WEBP);
});

test("removes an active PDF info dictionary, attached and detached XMP, and old orphaned info", async () => {
  const {PDFDocument, PDFName, PDFString, PDFStream} = pdfLib;
  const pdf = await PDFDocument.create();
  const page = pdf.addPage();
  page.drawText("A visible document line");
  pdf.setAuthor("Fixture Info Author");
  pdf.setCreator("Fixture Info Creator");
  pdf.setProducer("Fixture Info Producer");
  pdf.setCreationDate(new Date("2026-01-01T00:00:00Z"));
  const context = pdf.context;
  const subtype = {Type: "Metadata", Subtype: "XML"};
  pdf.catalog.set(PDFName.of("Metadata"), context.register(context.stream(XMP, subtype)));
  page.node.set(PDFName.of("Metadata"), context.register(context.flateStream(XMP, subtype)));
  context.register(context.stream(Buffer.from("Orphaned XMP Secret"), subtype));
  context.register(context.obj({Author: PDFString.of("Orphaned Info Secret")}));
  context.trailerInfo.ID = context.obj([PDFString.of("Private document ID"), PDFString.of("Private document ID")]);

  const result = await stripPdf(new Blob([await pdf.save({useObjectStreams: false})]));
  const rewritten = await PDFDocument.load(result.bytes, {updateMetadata: false});
  assert.equal(rewritten.getPageCount(), 1);
  assert.ok(rewritten.getPage(0).node.get(PDFName.of("Contents")));
  assert.equal(rewritten.context.trailerInfo.Info, undefined);
  assert.equal(rewritten.context.trailerInfo.ID, undefined);
  assert.equal(rewritten.getAuthor(), undefined);
  for (const [, object] of rewritten.context.enumerateIndirectObjects()) {
    const dict = object instanceof PDFStream ? object.dict : object;
    if (typeof dict.get === "function") {
      assert.equal(dict.get(PDFName.of("Metadata")), undefined);
      assert.notEqual(dict.get(PDFName.of("Type")), PDFName.of("Metadata"));
    }
  }
  const saved = Buffer.from(result.bytes).toString("latin1");
  for (const marker of ["Fixture Info", "Fixture XMP Secret", "Orphaned XMP Secret", "Orphaned Info Secret", "Private document ID"]) {
    assert.ok(!saved.includes(marker), marker);
  }
  for (const label of ["Author name", "Creator", "Producer", "Creation timestamp", "Modification timestamp", "XMP metadata", "Document identifier"]) {
    assert.ok(result.removed.includes(label), label);
  }
});

test("warns on unsupported files and rejects corrupted or falsely labeled supported images", async () => {
  const original = file(Buffer.from("opaque file"), "example.txt", "text/plain");
  assert.deepEqual(await sanitizeFile(original), {file: original, removed: [], checked: false});
  await assert.rejects(sanitizeFile(file(Buffer.from("not a jpeg"), "example.jpg", "image/jpeg")), /supported/);
  await assert.rejects(sanitizeFile(file(JPEG.subarray(0, -2), "truncated.jpg", "image/jpeg")), /end marker/);
  await assert.rejects(sanitizeFile(file(WEBP.subarray(0, -2), "truncated.webp", "image/webp")), /container size/);
});

test("blocks a PDF with an encryption dictionary and explains how to proceed", async () => {
  const pdf = await pdfLib.PDFDocument.create();
  pdf.addPage();
  pdf.context.trailerInfo.Encrypt = pdf.context.register(pdf.context.obj({Filter: "Standard"}));
  const protectedFile = new Blob([await pdf.save({useObjectStreams: false})]);
  await assert.rejects(stripPdf(protectedFile), /Unlock a copy/);
});
