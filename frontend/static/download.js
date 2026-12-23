import {EncryptedFileError, importShareKey, openEncryptedFile} from "./crypto.mjs";
import {bundleReceiver} from "./bundle-download.mjs";
import {isPasswordLink} from "./password.mjs";
import {VIEW_MAX_BYTES, VIEW_TYPES} from "./file-types.mjs";
import {ciphertextBody} from "./ciphertext-network.mjs";
import {protectViewer, showPreview, showViewer} from "./viewer.mjs";

const MEMORY_LIMIT = 32 * 1024 * 1024;
const [, id] = window.location.pathname.match(/^\/f\/([0-9a-f]{32})$/) ?? [];
const decryptButton = document.querySelector("#decrypt");
const decryptedFile = document.querySelector("#decrypted-file");
const filename = document.querySelector("#file-name");
const saveButton = document.querySelector("#save-file");
const previewButton = document.querySelector("#preview-file");
const previewNote = document.querySelector("#preview-note");
const status = document.querySelector("#status");
const viewer = document.querySelector("#view-panel");
const unlockSettings = document.querySelector("#unlock-settings");
const unlockPassword = document.querySelector("#unlock-password");
const abuse = document.querySelector("#abuse-report");
const abuseForm = document.querySelector("#abuse-form");
const abuseStatus = document.querySelector("#abuse-status");

if (id) {
  abuse.hidden = false;
  abuseForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = abuseForm.querySelector("button");
    button.disabled = true;
    try {
      const response = await fetch("/api/reports", {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({file_id: id, reason: document.querySelector("#abuse-reason").value}),
      });
      abuseStatus.textContent = response.ok ? "Report received." : "The report could not be sent. Try again later.";
    } catch {
      abuseStatus.textContent = "The report could not be sent. Try again later.";
    } finally {
      button.disabled = false;
    }
  });
}
const progressPanel = document.querySelector("#download-progress");
const progressBar = document.querySelector("#progress-bar");
const progressDetail = document.querySelector("#progress-detail");
const heading = document.querySelector("#file-heading");
const notice = document.querySelector("#file-notice");
const shareFacts = document.querySelector("#share-facts");
let viewerActivated = false;

function activateViewer() {
  if (viewerActivated) return;
  viewerActivated = true;
  decryptedFile.remove();
  document.querySelector("#file-page").classList.add("wide-viewer");
  document.title = "View-only file · VaultDrop";
  heading.textContent = "View-only file";
  notice.textContent = "The watermark helps trace leaks. Recipients can still take screenshots.";
  decryptButton.textContent = "Open viewer";
  protectViewer(viewer);
}

if (!globalThis.crypto?.subtle) {
  status.textContent = "Decryption requires HTTPS or a localhost address.";
} else if (id) {
  window.addEventListener("hashchange", () => window.location.reload());
  enableDownload();
}

function suggestedFilename(name) {
  const forbidden = '\\/:*?"<>|';
  const cleaned = Array.from(name, (character) =>
    forbidden.includes(character) || character.charCodeAt(0) < 32 ? "_" : character,
  ).join("").trim().replace(/\.+$/, "");
  return cleaned || "vaultdrop-file";
}

async function saveToDisk(handle, download) {
  let writable;
  try {
    writable = await handle.createWritable();
    for await (const chunk of download.chunks) await writable.write(chunk);
    // Commit only when every tag and the end of the stream verify.
    await writable.close();
  } catch (error) {
    if (writable) await writable.abort().catch(() => {});
    throw error;
  } finally {
    await download.discard();
  }
}

function formatBytes(bytes) {
  if (bytes < 1000) return `${bytes} B`;
  const [unit, label] = bytes < 1e6 ? [1e3, "KB"] : bytes < 1e9 ? [1e6, "MB"] : [1e9, "GB"];
  return `${Number((bytes / unit).toFixed(1))} ${label}`;
}

// Tell recipients what opening the link costs before they spend a use.
function showShareFacts() {
  const facts = shareFacts;
  const {size, uses, unit, expires} = facts.dataset;
  const parts = [];
  if (/^\d+$/.test(size)) parts.push(`About ${formatBytes(Number(size))}`);
  if (expires && !Number.isNaN(Date.parse(expires))) {
    parts.push(`Expires ${new Date(expires).toLocaleString(undefined, {dateStyle: "medium", timeStyle: "short"})}`);
  }
  const left = /^\d+$/.test(uses) ? Number(uses) : null;
  if (left !== null) parts.push(`${left} ${unit}${left === 1 ? "" : "s"} left`);
  let text = parts.join(" · ");
  if (left === 1) {
    text += unit === "session"
      ? ". This is the last session: once you open the files, the link stops working for anyone else."
      : `. This is the last ${unit}: once the file ${unit === "view" ? "opens" : "downloads"}, the link stops working.`;
  }
  facts.textContent = text;
  facts.hidden = !text;
}

function showNote(text) {
  decryptedFile.remove();
  document.title = "Secret note · VaultDrop";
  heading.textContent = "Secret note";
  // uses was counted before this read; the read just spent one.
  const left = /^\d+$/.test(shareFacts.dataset.uses) ? Number(shareFacts.dataset.uses) - 1 : 0;
  notice.textContent = left > 0
    ? `This note can be opened ${left} more time${left === 1 ? "" : "s"} with the same link. Copy it before you close this tab.`
    : "This note has been opened and the link no longer works. Copy it before you close this tab.";
  document.querySelector("#note-text").textContent = text;
  const copy = document.querySelector("#copy-note");
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(text);
      status.textContent = "Note copied.";
    } catch {
      status.textContent = "Select the note to copy it.";
    }
  });
  decryptButton.hidden = shareFacts.hidden = true;
  document.querySelector("#note").hidden = false;
  status.textContent = "";
  copy.focus();
}

async function enableDownload() {
  let key;
  const fragment = window.location.hash;
  const protectedLink = isPasswordLink(fragment);
  try {
    if (!protectedLink) key = await importShareKey(fragment);
    else {
      unlockSettings.hidden = false;
      unlockPassword.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && !decryptButton.disabled) decryptButton.click();
      });
    }
  } catch {
    status.textContent = "This link is missing a valid decryption key. Open the full share link.";
    return;
  }

  const directSave = typeof window.showSaveFilePicker === "function";
  let metadata;
  let fileSize;
  let fileBlob;
  let objectUrl;
  let transferring = false;
  let saved = false;
  let acceptedMemoryUse = false;
  const request = new AbortController();
  const isBundle = document.querySelector("#file-page").dataset.delivery === "bundle";
  const receiver = isBundle ? bundleReceiver(id, request.signal, status, suggestedFilename) : null;
  if (receiver) {
    heading.textContent = "Open shared files";
    notice.textContent = "Opening the file list uses one session, even if you don’t save anything. Keep this tab open. Reloading loses access on a one-use link.";
    decryptButton.textContent = "Open files";
  }
  showShareFacts();
  decryptButton.hidden = false;

  async function fetchEncrypted(section) {
    const response = await fetch(`/api/files/${id}/${section}`, {signal: request.signal});
    if (response.status === 404) {
      window.location.replace("/unavailable");
      return null;
    }
    if (!response.ok || !response.body) throw new Error("Could not download the encrypted file.");
    const body = await ciphertextBody(response, id, section, request.signal, () => {
      progressDetail.textContent = "Paused, reconnecting…";
    });
    return openEncryptedFile(section === "metadata" ? body : trackProgress(body), key);
  }

  function trackProgress(body) {
    let received = 0;
    transferring = true;
    progressBar.value = 0;
    progressDetail.textContent = "0%";
    progressPanel.hidden = false;
    return body.pipeThrough(new TransformStream({
      transform(chunk, controller) {
        received += chunk.byteLength;
        const done = Math.min(received, fileSize);
        progressBar.value = Math.min(99, 100 * done / (fileSize || 1));
        progressDetail.textContent = `${Math.floor(progressBar.value)}% · ${formatBytes(done)} of ${formatBytes(fileSize)}`;
        controller.enqueue(chunk);
      },
    }));
  }

  function endProgress() {
    transferring = false;
    progressPanel.hidden = true;
  }

  // The link may be spent already, so leaving now could lose the file.
  window.addEventListener("beforeunload", (event) => {
    if (transferring || (fileBlob && !saved)) event.preventDefault();
  });

  async function bufferFile() {
    const download = await fetchEncrypted("download");
    if (!download) return null;
    try {
      if (download.size !== fileSize || download.metadata.viewOnly || download.metadata.note !== metadata.note ||
          download.metadata.mimeType !== metadata.mimeType || download.metadata.name !== metadata.name) {
        throw new EncryptedFileError("The encrypted file details changed.");
      }
      const parts = [];
      for await (const chunk of download.chunks) parts.push(new Blob([chunk]));
      return new Blob(parts, {type: "application/octet-stream"});
    } finally {
      await download.discard();
      endProgress();
    }
  }

  decryptButton.addEventListener("click", async () => {
    decryptButton.disabled = true;
    status.textContent = "Checking the encrypted file…";
    try {
      if (!key) {
        try {
          key = await importShareKey(fragment, unlockPassword.value);
          unlockPassword.value = "";
          unlockSettings.hidden = true;
        } catch {
          status.textContent = "Could not unlock the share. Check the password and open the full link.";
          return;
        }
      }
      if (receiver) {
        await receiver.open(key);
        decryptButton.hidden = shareFacts.hidden = true;
        notice.textContent = "Choose a file to download, or save them all in order.";
        status.textContent = "";
        return;
      }
      const preview = await fetchEncrypted("metadata");
      if (!preview) return;
      metadata = preview.metadata;
      fileSize = preview.size;
      await preview.discard();

      if (metadata.viewOnly) {
        activateViewer();
        if (preview.size > VIEW_MAX_BYTES) {
          status.textContent = "This file exceeds the 32 MiB view-only limit.";
          return;
        }
        status.textContent = "Opening the watermarked viewer…";
        const download = await fetchEncrypted("view");
        if (!download) return;
        if (!download.metadata.viewOnly || download.metadata.recipientLabel !== metadata.recipientLabel ||
            download.metadata.mimeType !== metadata.mimeType || download.size !== preview.size) {
          await download.discard();
          throw new EncryptedFileError("View metadata changed.");
        }
        await showViewer(viewer, download);
        decryptButton.hidden = shareFacts.hidden = true;
        viewer.hidden = false;
        status.textContent = "";
        return;
      }

      if (metadata.note) {
        status.textContent = "Opening the note…";
        const blob = await bufferFile();
        if (!blob) return;
        showNote(await blob.text());
        return;
      }

      if (!directSave) {
        // Say so before the download is spent: this browser can't stream to disk.
        if (preview.size > MEMORY_LIMIT && !acceptedMemoryUse) {
          acceptedMemoryUse = true;
          decryptButton.textContent = "Download here";
          status.textContent = `This file is ${formatBytes(preview.size)}. This browser keeps all of it in memory until you save it, so close other tabs and apps first. If memory runs out, the download still counts. Chrome or Edge on a computer saves large files straight to disk.`;
          return;
        }

        status.textContent = "Downloading and decrypting…";
        fileBlob = await bufferFile();
        if (!fileBlob) return;
      }

      filename.textContent = metadata.name;
      previewButton.hidden = previewNote.hidden = fileSize > MEMORY_LIMIT || !VIEW_TYPES.has(metadata.mimeType);
      decryptButton.hidden = shareFacts.hidden = true;
      decryptedFile.hidden = false;
      status.textContent = directSave ? "Choose where to save the file." : "File decrypted and ready to save.";
    } catch (error) {
      if (receiver) {
        status.textContent = error instanceof EncryptedFileError
          ? "The file list could not be verified. Check the full link. No files were saved."
          : "Could not open the file list. A session may have been used. Keep this tab open to retry.";
        return;
      }
      status.textContent = error instanceof EncryptedFileError
        ? "Could not verify the file. The key may be wrong, or the file may be incomplete or changed. No file was saved."
        : (viewerActivated ? "The watermarked viewer could not display this file." :
          "The encrypted file could not be downloaded. Try again.");
    } finally {
      endProgress();
      decryptButton.disabled = false;
    }
  });

  previewButton.addEventListener("click", async () => {
    previewButton.disabled = saveButton.disabled = true;
    status.textContent = "Decrypting the file for preview…";
    try {
      fileBlob ??= await bufferFile();
      if (!fileBlob) return;
      await showPreview(viewer, fileBlob, metadata);
      viewer.hidden = false;
      status.textContent = "File decrypted and ready to save.";
    } catch (error) {
      status.textContent = fileBlob
        ? "This file could not be previewed. You can still save it."
        : (error instanceof EncryptedFileError
          ? "Could not verify the encrypted file. No file was saved."
          : "Could not load the preview. Try again.");
    } finally {
      previewButton.disabled = saveButton.disabled = false;
      if (fileBlob) {
        previewButton.hidden = previewNote.hidden = true;
        saveButton.focus();
      }
    }
  });

  saveButton.addEventListener("click", async () => {
    if (!metadata || metadata.viewOnly) return;
    if (fileBlob) {
      objectUrl ??= URL.createObjectURL(fileBlob);
      const link = document.createElement("a");
      link.href = objectUrl;
      link.download = metadata.name;
      link.click();
      saved = true;
      return;
    }

    previewButton.disabled = saveButton.disabled = true;
    let handle;
    try {
      handle = await window.showSaveFilePicker({suggestedName: suggestedFilename(metadata.name)});
    } catch (error) {
      status.textContent = error.name === "AbortError"
        ? "Save canceled. Choose a location to try again."
        : "Could not open the save dialog. Choose a location to try again.";
      previewButton.disabled = saveButton.disabled = false;
      return;
    }

    try {
      status.textContent = "Decrypting and saving…";
      const download = await fetchEncrypted("download");
      if (!download) return;
      if (download.metadata.viewOnly) {
        await download.discard();
        throw new EncryptedFileError("This file is view-only.");
      }
      await saveToDisk(handle, download);
      saved = true;
      saveButton.hidden = true;
      previewButton.hidden = previewNote.hidden = true;
      status.textContent = "File saved.";
    } catch (error) {
      decryptedFile.hidden = true;
      decryptButton.hidden = false;
      status.textContent = error instanceof EncryptedFileError
        ? "Download failed verification. The file was incomplete or changed. The partial save was discarded."
        : "The file could not be saved. Try downloading again.";
    } finally {
      endProgress();
      previewButton.disabled = saveButton.disabled = false;
    }
  });

  window.addEventListener("pagehide", () => {
    request.abort();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) window.location.reload();
  });
}
