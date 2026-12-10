import {detectViewType, PDF_TYPE, VIEW_MAX_BYTES, VIEW_TYPES} from "./file-types.mjs";
import {EncryptedFileError} from "./crypto.mjs";
import {drawWatermark, viewerShortcut, watermarkDate} from "./watermark.mjs";

const PDF_ASSETS = new URL("./vendor/pdfjs-6.5.438/", import.meta.url);
const MAX_CANVAS_WIDTH = 1440;
const MAX_CANVAS_HEIGHT = 1920;

export function protectViewer(panel) {
  panel.addEventListener("contextmenu", (event) => event.preventDefault());
  panel.addEventListener("dragstart", (event) => event.preventDefault());
  document.addEventListener("keydown", (event) => {
    if (viewerShortcut(event)) event.preventDefault();
  }, {capture: true});
}

async function consumeView(download) {
  const {size, metadata} = download;
  if (size > VIEW_MAX_BYTES || !metadata.viewOnly || !VIEW_TYPES.has(metadata.mimeType)) {
    throw new EncryptedFileError("The file cannot be viewed.");
  }

  // PDF.js needs random access. Bound memory and fill one buffer directly for
  // its worker, rather than building a second copy from decrypted chunks.
  if (metadata.mimeType === PDF_TYPE) {
    const bytes = new Uint8Array(size);
    let offset = 0;
    for await (const chunk of download.chunks) {
      bytes.set(new Uint8Array(chunk), offset);
      offset += chunk.byteLength;
    }
    return bytes;
  }

  const parts = [];
  for await (const chunk of download.chunks) parts.push(new Blob([chunk]));
  const image = new Blob(parts, {type: metadata.mimeType});
  if (await detectViewType(image) !== metadata.mimeType) {
    throw new EncryptedFileError("The image format did not match the encrypted metadata.");
  }
  return image;
}

async function renderImage(canvas, blob, recipientLabel, date) {
  const bitmap = await createImageBitmap(blob);
  try {
    const scale = Math.min(MAX_CANVAS_WIDTH / bitmap.width, MAX_CANVAS_HEIGHT / bitmap.height);
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.width = Math.max(360, width);
    canvas.height = Math.max(280, height);
    const context = canvas.getContext("2d");
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, (canvas.width - width) / 2, (canvas.height - height) / 2, width, height);
    if (recipientLabel) drawWatermark(context, canvas.width, canvas.height, recipientLabel, date);
    canvas.setAttribute("aria-label", recipientLabel ? "Watermarked image" : "Decrypted image preview");
    canvas.hidden = false;
  } finally {
    bitmap.close();
  }
}

async function renderPdf(panel, canvas, bytes, recipientLabel, date) {
  const pdfjs = await import(new URL("build/pdf.min.mjs", PDF_ASSETS));
  pdfjs.GlobalWorkerOptions.workerSrc = new URL("build/pdf.worker.min.mjs", PDF_ASSETS).href;
  const task = pdfjs.getDocument({
    data: bytes,
    isEvalSupported: false,
    enableXfa: false,
    useWasm: false,
    disableWorkerRendering: true,
    cMapUrl: new URL("cmaps/", PDF_ASSETS).href,
    cMapPacked: true,
    standardFontDataUrl: new URL("standard_fonts/", PDF_ASSETS).href,
    iccUrl: new URL("iccs/", PDF_ASSETS).href,
    wasmUrl: new URL("wasm/", PDF_ASSETS).href,
    maxImageSize: 32_000_000,
  });
  const closeWorker = () => void task.destroy().catch(() => {});
  window.addEventListener("pagehide", closeWorker, {once: true});

  try {
    const pdf = await task.promise;
    const navigation = panel.querySelector("#page-navigation");
    const previous = panel.querySelector("#previous-page");
    const next = panel.querySelector("#next-page");
    const count = panel.querySelector("#page-count");
    const status = panel.querySelector("#viewer-status");
    const surface = document.createElement("canvas");
    let current = 1;

    async function paintPage(number) {
      // Paint offscreen so an intermediate unwatermarked page never appears.
      previous.disabled = next.disabled = true;
      current = number;
      count.textContent = `Page ${number} of ${pdf.numPages}`;
      const page = await pdf.getPage(number);
      try {
        const natural = page.getViewport({scale: 1});
        const scale = Math.min(MAX_CANVAS_WIDTH / natural.width, MAX_CANVAS_HEIGHT / natural.height);
        if (!Number.isFinite(scale) || scale <= 0) throw new Error("Invalid PDF page size.");
        const viewport = page.getViewport({scale});
        surface.width = Math.max(1, Math.ceil(viewport.width));
        surface.height = Math.max(1, Math.ceil(viewport.height));
        await page.render({canvas: surface, viewport}).promise;
        if (recipientLabel) {
          drawWatermark(surface.getContext("2d"), surface.width, surface.height, recipientLabel, date);
        }
        canvas.width = surface.width;
        canvas.height = surface.height;
        canvas.getContext("2d").drawImage(surface, 0, 0);
        surface.width = surface.height = 0;
        const description = recipientLabel ? "Watermarked PDF" : "Decrypted PDF preview";
        canvas.setAttribute("aria-label", `${description} page ${number} of ${pdf.numPages}`);
        canvas.hidden = false;
      } finally {
        page.cleanup();
      }
    }

    async function navigate(delta) {
      status.textContent = "Rendering PDF page…";
      try {
        await paintPage(current + delta);
        status.textContent = "";
      } catch {
        status.textContent = "This PDF page could not be displayed.";
      } finally {
        previous.disabled = current <= 1;
        next.disabled = current >= pdf.numPages;
      }
    }

    await paintPage(1);
    previous.addEventListener("click", () => navigate(-1));
    next.addEventListener("click", () => navigate(1));
    previous.disabled = true;
    next.disabled = pdf.numPages <= 1;
    navigation.hidden = pdf.numPages <= 1;
  } catch (error) {
    window.removeEventListener("pagehide", closeWorker);
    await task.destroy().catch(() => {});
    throw error;
  }
}

export async function showViewer(panel, download) {
  const canvas = panel.querySelector("#view-canvas");
  const {name, recipientLabel, mimeType} = download.metadata;
  const date = watermarkDate();
  try {
    const content = await consumeView(download);
    panel.querySelector("#view-filename").textContent = name;
    panel.querySelector("#watermark-label").textContent = `Watermarked for ${recipientLabel} · ${date} UTC`;
    if (mimeType === PDF_TYPE) await renderPdf(panel, canvas, content, recipientLabel, date);
    else await renderImage(canvas, content, recipientLabel, date);
  } finally {
    await download.discard();
  }
}

export async function showPreview(panel, blob, {mimeType, viewOnly}) {
  if (viewOnly || blob.size > VIEW_MAX_BYTES || !VIEW_TYPES.has(mimeType) ||
      await detectViewType(blob) !== mimeType) {
    throw new Error("This file cannot be previewed.");
  }
  const canvas = panel.querySelector("#view-canvas");
  if (mimeType === PDF_TYPE) await renderPdf(panel, canvas, new Uint8Array(await blob.arrayBuffer()));
  else await renderImage(canvas, blob.slice(0, blob.size, mimeType));
  panel.setAttribute("aria-label", "Decrypted file preview");
  panel.querySelector("#view-filename").textContent = "File preview";
  panel.querySelector("#watermark-label").hidden = true;
}
