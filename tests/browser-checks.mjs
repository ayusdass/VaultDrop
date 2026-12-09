import {importShareKey, openEncryptedFile, prepareUpload} from "../frontend/static/crypto.mjs";
import {sanitizeFile} from "../frontend/static/metadata.mjs";

function check(condition, description) {
  if (!condition) throw new Error(description);
}

async function checkEncryption() {
  const input = new Uint8Array(5_000_017).map((_, index) => index % 239);
  const file = new File([input], "browser check.txt", {type: "text/plain"});
  const {fragment, parts} = await prepareUpload(file);
  const records = [];
  for await (const {body} of parts) records.push(body);

  const key = await importShareKey(fragment);
  const {metadata, chunks} = await openEncryptedFile(new Blob(records).stream(), key);
  check(metadata.name === file.name && metadata.mimeType === file.type, "File metadata differs");
  let offset = 0;
  let count = 0;
  for await (const buffer of chunks) {
    const chunk = new Uint8Array(buffer);
    check(chunk.every((byte, index) => byte === input[offset + index]), "File bytes differ");
    offset += chunk.length;
    count += 1;
  }
  check(offset === file.size && count === 2, "Expected two complete decrypted chunks");
}

async function checkJpeg() {
  const canvas = document.createElement("canvas");
  canvas.width = 8;
  canvas.height = 4;
  canvas.getContext("2d").fillRect(0, 0, canvas.width, canvas.height);
  const jpeg = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg"));
  check(jpeg?.type === "image/jpeg", "Browser could not create a JPEG fixture");
  const marker = "VaultDrop fixture comment";
  const text = new TextEncoder().encode(marker);
  const segment = new Uint8Array([0xff, 0xfe, 0, text.length + 2]);
  const file = new File([jpeg.slice(0, 2), segment, text, jpeg.slice(2)], "test.jpg", {type: "image/jpeg"});
  const cleaned = await sanitizeFile(file);
  check(cleaned.checked && cleaned.removed.includes("Comment"), "JPEG removal report did not list the comment");
  const bytes = new Uint8Array(await cleaned.file.arrayBuffer());
  check(!new TextDecoder().decode(bytes).includes(marker), "JPEG output still contains the comment");
  const bitmap = await createImageBitmap(cleaned.file);
  try {
    check(bitmap.width === canvas.width && bitmap.height === canvas.height, "Cleaned JPEG dimensions changed");
  } finally {
    bitmap.close();
  }
}

async function checkPdf() {
  const {PDFDocument, PDFName} = globalThis.PDFLib;
  const doc = await PDFDocument.create();
  doc.addPage().drawText("Visible test content");
  doc.setAuthor("VaultDrop fixture author");
  const stream = doc.context.stream(new TextEncoder().encode("<xmp>Fixture XMP</xmp>"), {
    Type: "Metadata",
    Subtype: "XML",
  });
  doc.catalog.set(PDFName.of("Metadata"), doc.context.register(stream));
  const file = new File([await doc.save()], "test.pdf", {type: "application/pdf"});

  const cleaned = await sanitizeFile(file);
  check(cleaned.checked && cleaned.removed.includes("Author name"), "PDF removal report did not list the author");
  check(cleaned.removed.includes("XMP metadata"), "PDF removal report did not list XMP");
  const bytes = await cleaned.file.arrayBuffer();
  const result = await PDFDocument.load(bytes, {updateMetadata: false});
  check(result.context.trailerInfo.Info === undefined, "PDF Info dictionary remains");
  check(result.catalog.get(PDFName.of("Metadata")) === undefined, "The PDF still links to XMP");
  check(!new TextDecoder().decode(bytes).includes("Fixture XMP"), "PDF output still contains the XMP fixture");
  check(result.getPage(0).node.get(PDFName.of("Contents")), "PDF page content is missing");
}

const checks = [
  ["Two-chunk encryption and decryption", checkEncryption],
  ["JPEG comment removal", checkJpeg],
  ["PDF Info dictionary and XMP removal", checkPdf],
];
const status = document.querySelector("#status");
const results = document.querySelector("#results");
let passed = 0;
for (const [name, run] of checks) {
  const result = document.createElement("li");
  try {
    await run();
    result.textContent = `Passed — ${name}`;
    passed += 1;
  } catch (error) {
    result.textContent = `Failed — ${name}. ${error.message}`;
  }
  results.append(result);
}
status.textContent = `${passed} of ${checks.length} browser checks passed.`;
