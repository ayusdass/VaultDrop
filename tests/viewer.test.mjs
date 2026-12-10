import assert from "node:assert/strict";
import {File} from "node:buffer";
import {test} from "node:test";
import {importShareKey, openEncryptedFile, prepareUpload} from "../frontend/static/crypto.mjs";
import {detectViewType, normalizeRecipient} from "../frontend/static/file-types.mjs";
import {showPreview} from "../frontend/static/viewer.mjs";
import {drawWatermark, viewerShortcut, watermarkDate} from "../frontend/static/watermark.mjs";
import {JPEG, WEBP} from "./metadata-fixtures.mjs";

test("view-only labels live inside the authenticated manifest", async () => {
  const label = "  Alex <recipient@example.test>  ";
  const file = new File([JPEG], "photo.jpg", {type: "image/jpeg"});
  const {fragment, parts} = await prepareUpload(file, {viewOnly: true, recipientLabel: label});
  const ciphertext = [];
  for await (const part of parts) ciphertext.push(part.body);
  const envelope = new Blob(ciphertext);
  assert.equal(Buffer.from(await envelope.arrayBuffer()).includes(Buffer.from(label.trim())), false);

  const download = await openEncryptedFile(envelope.stream(), await importShareKey(fragment));
  assert.deepEqual(download.metadata, {
    name: "photo.jpg", mimeType: "image/jpeg", viewOnly: true, recipientLabel: label.trim(),
  });
  const decoded = [];
  for await (const chunk of download.chunks) decoded.push(Buffer.from(chunk));
  assert.deepEqual(Buffer.concat(decoded), JPEG);
});

test("view-only rejects unsupported files, blank labels, and unsafe label controls", async () => {
  const text = new File(["Hello"], "example.txt", {type: "text/plain"});
  await assert.rejects(prepareUpload(text, {viewOnly: true, recipientLabel: "Alex"}), /cannot use view-only/);
  const image = new File([WEBP], "image.webp", {type: "image/webp"});
  for (const label of ["", "    ", "\u202eSomeone", "👩\nMessage", "x".repeat(81)]) {
    await assert.rejects(prepareUpload(image, {viewOnly: true, recipientLabel: label}), /recipient/);
  }
  assert.equal(normalizeRecipient("  Åsa  "), "Åsa");
  assert.equal(await detectViewType(text), null);
  assert.equal(await detectViewType(new File([JPEG], "wrong.txt", {type: "text/plain"})), "image/jpeg");
  assert.equal(await detectViewType(new File(["<svg/>"], "vector.svg", {type: "image/svg+xml"})), null);
});

test("download previews reject active markup, mismatched formats and view-only files", async () => {
  const markup = new Blob(["<svg/>"]);
  await assert.rejects(showPreview(null, markup, {mimeType: "image/svg+xml"}), /cannot be previewed/);
  await assert.rejects(showPreview(null, markup, {mimeType: "image/jpeg"}), /cannot be previewed/);
  await assert.rejects(
    showPreview(null, new Blob([JPEG]), {mimeType: "image/jpeg", viewOnly: true}),
    /cannot be previewed/,
  );
});

test("draws repeated translucent diagonal marks with a UTC date", () => {
  const marks = [];
  const calls = [];
  const context = {
    save: () => calls.push("save"),
    restore: () => calls.push("restore"),
    translate: () => {},
    rotate: (angle) => calls.push(angle),
    measureText: () => ({width: 170}),
    strokeText: () => {},
    fillText: (text, x, y) => marks.push({text, x, y}),
  };
  const date = watermarkDate(new Date("2026-12-09T00:30:00+05:30"));
  assert.equal(date, "2026-12-08");
  drawWatermark(context, 700, 900, "Demo Recipient", date);
  assert.deepEqual(calls, ["save", -Math.PI / 6, "restore"]);
  assert.ok(marks.length > 12);
  assert.ok(marks.every((mark) => mark.text === "Demo Recipient · 2026-12-08 UTC"));
  assert.ok(marks.some(({x, y}) => x < 0 && y < 0));
  assert.ok(marks.some(({x, y}) => x > 0 && y > 0));
  assert.match(context.fillStyle, /0\.32\)/);
});

test("intercepts platform save and print shortcuts after the viewer opens", () => {
  assert.equal(viewerShortcut({ctrlKey: true, key: "s"}), true);
  assert.equal(viewerShortcut({metaKey: true, key: "S"}), true);
  assert.equal(viewerShortcut({metaKey: true, key: "p"}), true);
  assert.equal(viewerShortcut({ctrlKey: true, key: "f"}), false);
  assert.equal(viewerShortcut({key: "s"}), false);
});
