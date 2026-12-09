// Production sends short-lived R2 URLs instead of proxying ciphertext.
// A signed transfer uses one admission and retrieves each part just in time.
function r2Fetch(url, range, signal) {
  return fetch(url, {
    headers: range ? {Range: range} : {},
    signal, cache: "no-store", credentials: "omit",
    redirect: "error", referrerPolicy: "no-referrer",
  });
}

export async function ciphertextBody(response, fileId, section, signal) {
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
  let closed = false;
  const transfer = new AbortController();
  const cancelled = () => transfer.abort();
  if (signal.aborted) cancelled();
  else signal.addEventListener("abort", cancelled, {once: true});

  const heartbeat = setInterval(async () => {
    try {
      const reply = await fetch(endpoint, {method: "PUT", headers, signal: transfer.signal});
      if (!reply.ok) transfer.abort();
    } catch {
      transfer.abort();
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

  return new ReadableStream({
    async pull(controller) {
      try {
        transfer.signal.throwIfAborted();
        while (index < grant.parts) {
          if (!reader) {
            const part = await fetch(`${endpoint}/parts/${index}`, {headers, signal: transfer.signal});
            if (!part.ok) throw new Error("The encrypted transfer expired or was revoked.");
            const {url} = await part.json();
            const object = await r2Fetch(url, null, transfer.signal);
            if (!object.ok || !object.body) throw new Error("Could not fetch the encrypted part.");
            reader = object.body.getReader();
          }
          const {done, value} = await reader.read();
          if (!done) {
            controller.enqueue(value);
            return;
          }
          reader.releaseLock();
          reader = undefined;
          index += 1;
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
