import {inflateMetadata, inspectXmp, textLabel} from "./metadata-fields.mjs";

export async function stripPdf(file) {
  const bundle = await import("./vendor/pdf-lib-1.17.1.min.js");
  const {PDFDocument, PDFArray, PDFDict, PDFName, PDFRef, PDFStream, EncryptedPDFError} =
    bundle.default ?? globalThis.PDFLib;
  let document;
  try {
    document = await PDFDocument.load(await file.arrayBuffer(), {
      updateMetadata: false, throwOnInvalidObject: true,
    });
  } catch (error) {
    // The pinned bundle's transpiled Error subclasses do not preserve instanceof.
    if (error instanceof Error && error.message === new EncryptedPDFError().message) {
      throw new Error("This PDF is encrypted. Unlock a copy before sharing it.");
    }
    throw new Error("The PDF could not be read safely.");
  }

  const context = document.context;
  const removed = new Set();
  const name = (key) => PDFName.of(key);
  const metadata = name("Metadata");
  const {Info: info, ID: id, Root: root} = context.trailerInfo;
  const omitted = new Set();
  if (info) {
    removed.add("PDF document info dictionary");
    const infoDict = context.lookup(info);
    if (infoDict instanceof PDFDict) {
      for (const key of infoDict.keys()) {
        const field = key.decodeText();
        removed.add(textLabel(field) ?? `PDF info field (${field.slice(0, 64)})`);
      }
      omitted.add(infoDict);
    }
    delete context.trailerInfo.Info;
  }
  if (id) {
    removed.add("Document identifier");
    delete context.trailerInfo.ID;
  }

  const inspected = new Set();
  async function removeXmp(object) {
    const stream = context.lookup(object);
    if (!stream || omitted.has(stream)) return;
    omitted.add(stream);
    removed.add("XMP metadata");
    if (!(stream instanceof PDFStream)) return;

    let bytes = stream.getContents();
    const filter = stream.dict.lookup(name("Filter"));
    if (filter === name("FlateDecode") ||
        (filter instanceof PDFArray && filter.size() === 1 && filter.lookup(0) === name("FlateDecode"))) {
      bytes = await inflateMetadata(bytes);
    } else if (filter) {
      return; // Remove the stream even when its fields cannot be read.
    }
    inspectXmp(bytes, removed);
  }

  // Look in the catalog, pages, streams and nested objects, not just the
  // top-level catalog. PDF writers can keep detached and superseded objects.
  let signed = false;
  const objects = context.enumerateIndirectObjects();
  const pending = objects.map(([, object]) => object);
  while (pending.length) {
    const object = pending.pop();
    if (inspected.has(object)) continue;
    inspected.add(object);
    if (object instanceof PDFStream && object.dict.get(name("Type")) === metadata) {
      await removeXmp(object);
      continue;
    }
    const dict = object instanceof PDFStream ? object.dict : object;
    if (dict instanceof PDFDict) {
      if (dict.has(metadata)) {
        removed.add("XMP metadata");
        await removeXmp(dict.get(metadata));
        dict.delete(metadata);
      }
      signed ||= dict.get(name("Type")) === name("Sig") || dict.has(name("ByteRange"));
      pending.push(...dict.values());
    } else if (object instanceof PDFArray) {
      for (let index = 0; index < object.size(); index += 1) pending.push(object.get(index));
    }
  }

  // Retain only objects reachable from the active catalog. Omitting old
  // references alone would still leave their bytes in pdf-lib's fresh output.
  const keep = new Set();
  const visited = new Set();
  pending.push(root);
  while (pending.length) {
    const entry = pending.pop();
    if (visited.has(entry)) continue;
    visited.add(entry);
    if (entry instanceof PDFRef) keep.add(entry);
    const resolved = context.lookup(entry);
    const dict = resolved instanceof PDFStream ? resolved.dict : resolved;
    if (dict instanceof PDFDict) {
      for (const [key, child] of dict.entries()) {
        if (omitted.has(context.lookup(child))) dict.delete(key);
        else pending.push(child);
      }
    } else if (dict instanceof PDFArray) {
      for (let index = dict.size() - 1; index >= 0; index -= 1) {
        if (omitted.has(context.lookup(dict.get(index)))) dict.remove(index);
        else pending.push(dict.get(index));
      }
    }
  }
  for (const [ref, object] of objects) {
    if (!keep.has(ref) || omitted.has(object)) context.delete(ref);
  }

  const bytes = await document.save({addDefaultPage: false, updateFieldAppearances: false, useObjectStreams: false});
  return {bytes, removed: [...removed], signed};
}
