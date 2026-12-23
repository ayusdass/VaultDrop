// Production sends short-lived R2 URLs instead of proxying ciphertext.
// A signed transfer uses one admission and retrieves each part just in time.
function r2Fetch(url, range, signal) {
  return fetch(url, {
    headers: range ? {Range: range} : {},
    signal, cache: "no-store", credentials: "omit",
    redirect: "error", referrerPolicy: "no-referrer",
  });
}

// A one-use link is spent when the transfer starts, so a dropped connection must not end it.
// The server keeps an idle transfer for two minutes; stop a little earlier.
const RETRY_WINDOW_MS = 100_000;
const STALL_MS = 30_000;

export class TransferEnded extends Error {}

function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    const cancelled = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", cancelled);
      resolve();
    }, ms);
    signal.addEventListener("abort", cancelled, {once: true});
  });
}

// Repeats an operation until it succeeds, the window closes, or it throws TransferEnded.
export async function keepTrying(operation, signal, onPause) {
  const deadline = Date.now() + RETRY_WINDOW_MS;
  for (let delay = 500; ; delay = Math.min(delay * 2, 8000)) {
    signal.throwIfAborted();
    try {
      return await operation();
    } catch (error) {
      if (signal.aborted || error instanceof TransferEnded || Date.now() + delay > deadline) throw error;
      onPause?.();
      await pause(delay, signal);
    }
  }
}

// A connection can go silent without closing. Treat a long silence as a drop.
export async function beforeStall(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("The connection stalled.")), STALL_MS);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

export async function ciphertextBody(response, fileId, section, signal, onPause) {
  if (!response.headers.get("content-type")?.startsWith("application/json")) return response.body;
  const grant = await response.json();
  if (section === "metadata") {
    const metadata = await r2Fetch(grant.url, grant.range, signal);
    if (!metadata.ok || (grant.range && metadata.status !== 206)) throw new Error("Could not fetch encrypted metadata.");
    return metadata.body;
  }

  const endpoint = `/api/transfers/${fileId}`;
  const headers = {Authorization: `Bearer ${grant.token}`};
  let index = 0;
  let reader;
  let received = 0; // Bytes of the current part already passed on.
  let skip = 0;
  let closed = false;
  const transfer = new AbortController();
  const cancelled = () => transfer.abort();
  if (signal.aborted) cancelled();
  else signal.addEventListener("abort", cancelled, {once: true});

  const heartbeat = setInterval(async () => {
    try {
      const reply = await fetch(endpoint, {method: "PUT", headers, signal: transfer.signal});
      if (reply.status === 404) transfer.abort();
    } catch {
      // The next heartbeat or part request renews the transfer.
    }
  }, 30_000);

  async function finish() {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    signal.removeEventListener("abort", cancelled);
    transfer.abort();
    if (reader) await reader.cancel().catch(() => {});
    // The server also expires leases if the tab closes before this arrives.
    void fetch(endpoint, {method: "DELETE", headers, keepalive: true}).catch(() => {});
  }

  async function openPart() {
    const part = await beforeStall(fetch(`${endpoint}/parts/${index}`, {headers, signal: transfer.signal}));
    if (part.status === 404) throw new TransferEnded("The encrypted transfer expired or was revoked.");
    if (!part.ok) throw new Error("Could not request the encrypted part.");
    const {url} = await part.json();
    const object = await beforeStall(r2Fetch(url, null, transfer.signal));
    if (!object.ok || !object.body) throw new Error("Could not fetch the encrypted part.");
    reader = object.body.getReader();
    skip = received; // A stored part never changes, so a new request repeats the same bytes.
  }

  // Returns the next new bytes, or null at the end of the last part.
  async function nextBytes() {
    try {
      while (index < grant.parts) {
        if (!reader) await openPart();
        const {done, value} = await beforeStall(reader.read());
        if (done) {
          reader.releaseLock();
          reader = undefined;
          index += 1;
          received = 0;
          continue;
        }
        const fresh = value.subarray(Math.min(skip, value.byteLength));
        skip -= value.byteLength - fresh.byteLength;
        if (!fresh.byteLength) continue;
        received += fresh.byteLength;
        return fresh;
      }
      return null;
    } catch (error) {
      void reader?.cancel().catch(() => {});
      reader = undefined;
      throw error;
    }
  }

  return new ReadableStream({
    async pull(controller) {
      try {
        const bytes = await keepTrying(nextBytes, transfer.signal, onPause);
        if (bytes) {
          controller.enqueue(bytes);
          return;
        }
        await finish();
        controller.close();
      } catch (error) {
        await finish();
        controller.error(error);
      }
    },
    cancel: finish,
  });
}
