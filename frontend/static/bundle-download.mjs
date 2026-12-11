import {decryptMember, openBundle} from "./bundle.mjs";
import {ciphertextBody} from "./ciphertext-network.mjs";
import {CHUNK_BYTES, EncryptedFileError} from "./crypto.mjs";
import {detectViewType, VIEW_MAX_BYTES, VIEW_TYPES} from "./file-types.mjs";

function canShareImage(file) {
  if (file.size > VIEW_MAX_BYTES || !file.mimeType.startsWith("image/") ||
      !VIEW_TYPES.has(file.mimeType) || !navigator.share || !navigator.canShare) return false;
  try {
    return navigator.canShare({files: [new File(["x"], "image." + file.mimeType.slice(6), {type: file.mimeType})]});
  } catch {
    return false;
  }
}

function downloadBlob(blob, name) {
  const a = document.createElement("a");
  a.download = name;
  a.href = URL.createObjectURL(blob);
  a.click();
  // Release each blob before Save all starts the next file.
  return new Promise(resolve => setTimeout(() => {
    URL.revokeObjectURL(a.href);
    resolve();
  }, 750));
}

async function unusedHandle(directory, name) {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : "";
  for (let n = 1; n <= 1000; n++) {
    const next = n === 1 ? name : stem + " (" + n + ")" + extension;
    try {
      await directory.getFileHandle(next);
    } catch (error) {
      if (error.name === "NotFoundError") return directory.getFileHandle(next, {create: true});
      if (error.name !== "TypeMismatchError") throw error;
    }
  }
  throw new Error("Choose a different folder.");
}

export function bundleReceiver(id, signal, status, suggestedFilename) {
  const grid = document.querySelector("#member-grid");
  const saveAll = document.querySelector("#save-all");
  const note = document.querySelector("#session-note");
  const urls = [];
  const endpoint = "/api/transfers/" + id;
  let token;
  let expires;
  let timer;
  let readyImage;
  let busy = false;
  let ended = false;

  function end() {
    ended = true;
    clearTimeout(timer);
    token = readyImage = undefined;
    for (const url of urls) URL.revokeObjectURL(url);
    grid.replaceChildren();
    saveAll.onclick = null;
    saveAll.disabled = true;
    note.textContent = "This session has ended. Open the original link again if it has uses left.";
    status.textContent = note.textContent;
  }
  signal.addEventListener("abort", end, {once: true});

  async function read(response) {
    if (response.status === 404) {
      if (token) end();
      else window.location.replace("/unavailable");
    }
    if (!response.ok) throw new Error("Transfer unavailable.");
    // The same per-object path works for local octet streams and signed R2
    // URLs. The bearer is sent to VaultDrop only, never forwarded to R2.
    const stream = await ciphertextBody(response, id, "metadata", signal);
    const reader = stream.getReader();
    const pieces = [];
    let size = 0;
    try {
      for (;;) {
        const {done, value} = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > CHUNK_BYTES + 16) {
          await reader.cancel().catch(() => {});
          throw new EncryptedFileError("Oversized encrypted record.");
        }
        pieces.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return new Blob(pieces).arrayBuffer();
  }

  async function fetchObject(path) {
    if (!token || ended) throw new Error("This session has ended.");
    return read(await fetch(endpoint + path, {headers: {Authorization: "Bearer " + token}, signal}));
  }

  function setBusy(value) {
    busy = value;
    saveAll.disabled = ended || value;
    for (const button of grid.querySelectorAll("button")) button.disabled = ended || value;
  }

  function galleryLabel(button, name, text) {
    button.textContent = text;
    button.setAttribute("aria-label", text + " " + name);
  }

  async function open(key) {
    if (ended) throw new Error("Session ended.");
    let ciphertext;
    if (!token) {
      const response = await fetch("/api/files/" + id + "/claim", {method: "POST", signal});
      if (response.ok) {
        token = response.headers.get("X-Bundle-Claim");
        const seconds = Number(response.headers.get("X-Claim-Seconds"));
        if (!/^[A-Za-z0-9_-]{43}$/.test(token) || !(seconds > 0 && seconds <= 900)) throw new Error();
        expires = new Date(Date.now() + seconds * 1000);
        timer = setTimeout(end, seconds * 1000);
      }
      ciphertext = await read(response);
    } else {
      ciphertext = await fetchObject("/manifest");
    }
    const files = await openBundle(ciphertext, key, id);
    if (ended) throw new Error("Session ended.");
    const cards = [];
    grid.replaceChildren();

    async function save(position, gallery = false, directory = null) {
      const file = files[position];
      const {message, share} = cards[position];
      const name = suggestedFilename(file.name.replace(/[\p{Cc}\p{Bidi_Control}]/gu, "_"));
      const large = file.size > VIEW_MAX_BYTES;
      let writable;
      try {
        if (gallery && readyImage?.position === position) {
          await navigator.share({files: [readyImage.file]});
          readyImage = undefined;
          galleryLabel(share, file.name, "Save to gallery");
          message.textContent = "Share sheet closed.";
          return;
        }
        if (readyImage) {
          galleryLabel(cards[readyImage.position].share, files[readyImage.position].name, "Save to gallery");
          readyImage = undefined;
        }
        if (directory || large) {
          if (!directory && !window.showSaveFilePicker) {
            message.textContent = "Files over 32 MiB need direct saving in desktop Chrome.";
            return;
          }
          const handle = directory ? await unusedHandle(directory, name)
            : await window.showSaveFilePicker({suggestedName: name});
          writable = await handle.createWritable();
        }
        message.textContent = "Decrypting…";
        const pieces = [];
        let done = 0;
        const chunks = decryptMember(key, id, file, position, (member, index) =>
          fetchObject("/members/" + member + "/" + index));
        for await (const bytes of chunks) {
          if (writable) await writable.write(bytes);
          else pieces.push(new Blob([bytes]));
          done += bytes.byteLength;
          message.textContent = "Decrypting… " + Math.floor(done / (file.size || 1) * 100) + "%";
        }
        if (writable) {
          await writable.close();
          message.textContent = "Saved.";
          return;
        }
        // Only use an image MIME type after checking the decrypted signature.
        // Other downloads stay binary, even if an untrusted sender labels them HTML.
        const blob = new Blob(pieces, {type: "application/octet-stream"});
        const imageType = file.mimeType.startsWith("image/") && VIEW_TYPES.has(file.mimeType) &&
          (await detectViewType(blob)) === file.mimeType ? file.mimeType : null;
        const image = imageType ? new File([blob], name, {type: imageType}) : null;
        if (gallery) {
          if (!image || !navigator.canShare({files: [image]})) {
            message.textContent = "Use Download for this file.";
            return;
          }
          // Web Share requires fresh user activation. A second tap works even
          // after a slow download has consumed the original gesture.
          readyImage = {position, file: image};
          galleryLabel(share, file.name, "Open share sheet");
          message.textContent = "Ready. Tap Open share sheet, then choose Save Image.";
        } else {
          await downloadBlob(image ?? blob, name);
          message.textContent = "Download requested.";
        }
      } catch (error) {
        if (writable) await writable.abort().catch(() => {});
        message.textContent = error.name === "AbortError" ? "Canceled. You can try again."
          : error instanceof EncryptedFileError ? "Verification failed. No file was saved."
            : "Could not save this file. Try Download again.";
      }
    }

    async function run(action) {
      if (busy || ended) return;
      setBusy(true);
      try {
        await action();
      } catch (error) {
        status.textContent = error.name === "AbortError" ? "Save canceled." : "Try downloading each file separately.";
      } finally {
        setBusy(false);
        if (readyImage && !ended) cards[readyImage.position].share.focus();
      }
    }

    function button(text, name, action) {
      const element = document.createElement("button");
      element.type = "button";
      element.textContent = text;
      element.setAttribute("aria-label", text + " " + name);
      element.addEventListener("click", () => run(action));
      return element;
    }

    for (const [position, file] of files.entries()) {
      const row = document.createElement("li");
      if (file.thumbnail) {
        const img = document.createElement("img");
        img.alt = "";
        const bytes = Uint8Array.from(atob(file.thumbnail), char => char.charCodeAt(0));
        img.src = URL.createObjectURL(new Blob([bytes], {type: "image/jpeg"}));
        urls.push(img.src);
        row.append(img);
      } else {
        const icon = document.createElement("span");
        icon.className = "member-icon glyph glyph-file";
        icon.setAttribute("aria-hidden", "true");
        row.append(icon);
      }
      const name = document.createElement("bdi");
      name.textContent = file.name;
      const detail = document.createElement("small");
      detail.textContent = file.size.toLocaleString() + (file.size === 1 ? " byte" : " bytes");
      const message = document.createElement("p");
      message.className = "member-status";
      message.setAttribute("role", "status");
      row.append(name, detail, button("Download", file.name, () => save(position)));
      let share;
      if (canShareImage(file)) {
        share = button("Save to gallery", file.name, () => save(position, true));
        share.className = "secondary";
        row.append(share);
      }
      row.append(message);
      cards.push({message, share});
      grid.append(row);
    }
    saveAll.onclick = () => run(async () => {
      const large = files.some(file => file.size > VIEW_MAX_BYTES);
      if (large && !window.showDirectoryPicker) {
        status.textContent = "For files over 32 MiB, use individual downloads in desktop Chrome. Saving smaller files now.";
      }
      const directory = large && window.showDirectoryPicker
        ? await window.showDirectoryPicker({mode: "readwrite"}) : null;
      for (let position = 0; position < files.length && !ended; position++) {
        if (large && !directory && files[position].size > VIEW_MAX_BYTES) {
          cards[position].message.textContent = "Use Download in desktop Chrome for this larger file.";
          continue;
        }
        await save(position, false, directory);
      }
    });
    document.querySelector("#bundle-count").textContent = files.length + " files";
    note.textContent = "Keep this tab open. Access ends at " + expires.toLocaleTimeString() + " or earlier if revoked.";
    document.querySelector("#bundle").hidden = false;
  }
  return {open};
}
