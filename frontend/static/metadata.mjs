import {normalizeImage, stripImage} from "./image-metadata.mjs";
import {detectSanitizableType, PDF_TYPE} from "./file-types.mjs";

const SUPPORTED_NAMES = /\.(jpe?g|png|webp|pdf)$/i;
const SUPPORTED_TYPES = new Set(["image/jpeg", "image/jpg", "image/png", "image/webp", "application/pdf"]);

function inPdfWorker(file, signal) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./pdf-metadata-worker.mjs", import.meta.url), {type: "module"});
    function stop() {
      worker.terminate();
      signal?.removeEventListener("abort", onAbort);
    }
    function onAbort() {
      stop();
      reject(signal.reason);
    }
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, {once: true});
    worker.onmessage = ({data}) => {
      stop();
      if (data.error) reject(new Error(data.error));
      else resolve(data);
    };
    worker.onerror = (event) => {
      event.preventDefault();
      stop();
      reject(new Error("The PDF metadata check could not run safely."));
    };
    worker.postMessage(file);
  });
}

export async function sanitizeFile(file, {signal} = {}) {
  const type = await detectSanitizableType(file);
  signal?.throwIfAborted();
  if (!type) {
    if (SUPPORTED_TYPES.has(file.type) || SUPPORTED_NAMES.test(file.name)) {
      throw new Error("This file does not match a supported image or PDF format.");
    }
    return {file, removed: [], checked: false};
  }

  if (type === PDF_TYPE) {
    const {bytes, removed, signed} = await inPdfWorker(file, signal);
    return {
      file: new File([bytes], file.name, {type, lastModified: 0}),
      removed,
      checked: true,
      note: signed ? "This PDF was rewritten. Existing digital signatures may no longer validate." : null,
    };
  }

  const image = await stripImage(file, type, signal);
  signal?.throwIfAborted();
  let blob = image.blob;
  let filename = file.name;
  let note = null;
  if (image.orientation !== 1 || image.colorProfile) {
    if (image.animated) {
      throw new Error("This animated image needs orientation or color conversion. Export a copy without that metadata to preserve its animation.");
    }
    blob = await normalizeImage(blob, image.orientation, image.colorProfile);
    const dot = filename.lastIndexOf(".");
    filename = (dot > 0 ? filename.slice(0, dot) : filename) + ".png";
    if (image.colorProfile) image.removed.add("Source ICC color profile");
    note = "Saved as a lossless PNG to preserve orientation or color without the source metadata.";
  }

  signal?.throwIfAborted();
  return {
    file: new File([blob], filename, {type: blob.type, lastModified: 0}),
    removed: [...image.removed],
    checked: true,
    note,
  };
}
