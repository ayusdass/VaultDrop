import {ciphertextSize, prepareBundle} from "./bundle.mjs";
import {prepareUpload} from "./crypto.mjs";

const REQUEST_TIMEOUT_MS = 30_000;
const UPLOAD_STALL_MS = 45_000;

class UploadError extends Error {
  constructor(status, retryAfter = 0) {
    super("Upload request failed.");
    this.status = status;
    this.retryAfter = retryAfter;
    this.retryable = status === 0 || status === 408 || status === 429 || status >= 500;
  }
}

async function retry(operation, onPause) {
  let delay = 1000;
  for (;;) {
    try {
      return await operation();
    } catch (error) {
      if (!error.retryable) throw error;
      onPause();
      await new Promise((resolve) => setTimeout(resolve, Math.max(delay, error.retryAfter || 0)));
      delay = Math.min(delay * 2, 8000);
    }
  }
}

async function jsonRequest(path, options) {
  let response;
  try {
    response = await fetch(path, {...options, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)});
  } catch {
    throw new UploadError(0);
  }
  if (!response.ok) {
    const error = new UploadError(response.status, 1000 * Number(response.headers.get("Retry-After") || 0));
    if (path === "/api/uploads" && response.status === 429) error.retryable = false;
    throw error;
  }
  try {
    return await response.json();
  } catch {
    // A connection can fail after the response headers have arrived.
    throw new UploadError(0);
  }
}

function sendPart(path, token, part, onProgress) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    let timer;
    const started = performance.now();

    function resetStallTimer() {
      clearTimeout(timer);
      timer = setTimeout(() => request.abort(), UPLOAD_STALL_MS);
    }

    request.open("PUT", path);
    request.setRequestHeader("Content-Type", "application/octet-stream");
    request.setRequestHeader("Authorization", `Bearer ${token}`);
    request.upload.addEventListener("progress", (event) => {
      resetStallTimer();
      const seconds = Math.max(0.001, (performance.now() - started) / 1000);
      onProgress(Math.min(event.loaded, part.plainBytes), event.loaded / seconds);
    });
    request.addEventListener("load", () => {
      if (request.status === 204) resolve();
      else reject(new UploadError(request.status, 1000 * Number(request.getResponseHeader("Retry-After") || 0)));
    });
    request.addEventListener("error", () => reject(new UploadError(0)));
    request.addEventListener("abort", () => reject(new UploadError(0)));
    request.addEventListener("loadend", () => clearTimeout(timer));
    resetStallTimer();
    request.send(part.body);
  });
}

export async function uploadFile(file, {expiryHours, downloadLimit, viewOnly, recipientLabel, note, password, turnstileToken, notifyEmail, notifyWebhook, onPause, onStage, onProgress, onFileProgress}) {
  const single = file.items ? null : await prepareUpload(file, {viewOnly, recipientLabel, note, password});
  const sizes = file.items
    ? {member_sizes: file.items.map(item => ciphertextSize(item.file))}
    : {file_size: file.size};
  onStage("Starting upload…");
  const session = await retry(() => jsonRequest("/api/uploads", {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify({
      ...sizes, expiry_hours: expiryHours, download_limit: downloadLimit, view_only: viewOnly, turnstile_token: turnstileToken,
      notify_email: notifyEmail, notify_webhook: notifyWebhook,
    }),
  }), onPause);
  const {upload_id: id, upload_token: token, manage_token: manageToken} = session;
  const validToken = /^[A-Za-z0-9_-]{43}$/;
  if (!/^[0-9a-f]{32}$/.test(id) || !validToken.test(token) || !validToken.test(manageToken)) {
    throw new Error("Invalid upload session.");
  }

  const {fragment, parts} = single ?? await prepareBundle(file.items, id, session.member_ids, password);
  const sessionPath = `/api/uploads/${id}`;
  const headers = {Authorization: `Bearer ${token}`};
  let uploadedBytes = 0;

  for await (const part of parts) {
    let attempted = false;
    let lastSpeed = 0;
    await retry(async () => {
      if (attempted) {
        const status = await jsonRequest(sessionPath, {headers});
        if (status.received_parts > part.index) return;
        if (status.received_parts !== part.index) throw new Error("Unexpected upload progress.");
      }
      attempted = true;
      onStage("Uploading encrypted chunks…");
      await sendPart(`${sessionPath}/parts/${part.index}`, token, part, (bytes, speed) => {
        lastSpeed = speed;
        onProgress(uploadedBytes + bytes, speed);
        if (part.position !== undefined) onFileProgress?.(part.position, part.start + bytes, false);
      });
    }, onPause);
    if (part.position !== undefined) onFileProgress?.(part.position, part.start + part.plainBytes, true);
    uploadedBytes += part.plainBytes;
    onProgress(uploadedBytes, lastSpeed);
  }

  const result = await retry(() => {
    onStage("Finishing upload…");
    return jsonRequest(`${sessionPath}/complete`, {method: "POST", headers});
  }, onPause);
  if (result.file_id !== id) throw new Error("Invalid share ID.");
  return {id, fragment, manageToken};
}
