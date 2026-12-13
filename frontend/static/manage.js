const [, id] = window.location.pathname.match(/^\/manage\/([0-9a-f]{32})$/) ?? [];
const token = window.location.hash.slice(1);
const status = document.querySelector("#status");
const controls = document.querySelector("#controls");
const revokeButton = document.querySelector("#revoke");
const refresh = document.querySelector("#refresh");
const older = document.querySelector("#older");
const events = document.querySelector("#events");
const log = document.querySelector("#access-log");
const empty = document.querySelector("#empty-log");
const shareState = document.querySelector("#share-state");
const date = new Intl.DateTimeFormat(undefined, {dateStyle: "medium", timeStyle: "long"});
let offset = null;

function formatBytes(bytes) {
  if (bytes < 1000) return `${bytes} B`;
  const [unit, label] = bytes < 1e6 ? [1e3, "KB"] : bytes < 1e9 ? [1e6, "MB"] : [1e9, "GB"];
  return `${Number((bytes / unit).toFixed(1))} ${label}`;
}

window.addEventListener("hashchange", () => window.location.reload());

if (id && /^[A-Za-z0-9_-]{43}$/.test(token)) {
  const path = `/api/manage/${id}`;
  const headers = {Authorization: `Bearer ${token}`};

  async function load(start = 0) {
    const response = await fetch(`${path}?offset=${start}`, {headers});
    if (response.status === 404) {
      controls.hidden = true;
      status.textContent = "This manage link is no longer available.";
      return;
    }
    if (!response.ok) throw new Error("Could not load the activity log.");
    const details = await response.json();
    const unit = details.bundle ? "sessions" : details.view_only ? "views" : "downloads";
    const facts = [`Expires ${date.format(new Date(details.expires_at))}`];
    if (details.size_bytes != null) facts.push(`About ${formatBytes(details.size_bytes)}`);
    if (details.download_limit != null) {
      const left = details.download_limit - details.downloads_used;
      facts.push(`${details.downloads_used} of ${details.download_limit} ${unit} used, ${left} left`);
    }
    shareState.textContent = details.available
      ? facts.join(" · ")
      : details.active_claim ? "No new sessions left. You can still revoke active access."
        : "This share link is no longer available.";
    if (start === 0) events.replaceChildren();
    for (const entry of details.events) {
      const row = events.insertRow();
      for (const value of [
        date.format(new Date(entry.timestamp)), entry.action,
        entry.country ?? "Unknown", entry.browser, entry.device,
      ]) {
        row.insertCell().textContent = value;
      }
    }
    offset = details.next_offset;
    revokeButton.hidden = !details.available && !details.active_claim;
    log.hidden = events.rows.length === 0;
    empty.hidden = events.rows.length !== 0;
    older.hidden = offset === null;
    controls.hidden = false;
    status.textContent = "";
  }

  async function refreshLog(start = 0) {
    refresh.disabled = older.disabled = true;
    try {
      await load(start);
    } catch {
      status.textContent = "Could not load the access log. Try again.";
    } finally {
      refresh.disabled = older.disabled = false;
    }
  }

  refresh.addEventListener("click", () => refreshLog());
  older.addEventListener("click", () => refreshLog(offset));
  revokeButton.addEventListener("click", async () => {
    revokeButton.disabled = true;
    try {
      const response = await fetch(`${path}/revoke`, {method: "POST", headers});
      if (!response.ok) throw new Error("Revoke failed.");
      revokeButton.hidden = true;
      shareState.textContent = "This share link is no longer available.";
      status.textContent = "Share link revoked.";
    } catch {
      status.textContent = "Could not revoke the share link. Try again.";
    } finally {
      revokeButton.disabled = false;
    }
  });
  refreshLog();
} else {
  status.textContent = "This link is missing a valid manage key. Open the full manage link.";
}
