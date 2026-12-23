import {indexedStore, shareList} from "./my-shares.mjs";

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
const limits = document.querySelector("#limits");
const newExpiry = limits.elements.expires;
const newLimit = document.querySelector("#new-limit");
let offset = null;

document.querySelector("#new-expiry").addEventListener("change", (event) => event.currentTarget.classList.add("pill-anim"));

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
    limits.hidden = !details.available || details.download_limit == null;
    if (!limits.hidden) {
      newExpiry[0].checked = true;
      newLimit.min = details.downloads_used + 1;
      newLimit.value = details.download_limit;
      document.querySelector("#new-limit-label").textContent = `${unit[0].toUpperCase()}${unit.slice(1)} allowed`;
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
    // Keep this browser's My shares entry, if there is one, in step with the link.
    if (details.expires_at) {
      shareList(indexedStore()).update(id, {
        expiresAt: Date.parse(details.expires_at), limit: details.download_limit,
      }).catch(() => {});
    }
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
  limits.addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = limits.querySelector("button");
    button.disabled = true;
    try {
      const response = await fetch(`${path}/limits`, {
        method: "POST", headers: {...headers, "Content-Type": "application/json"},
        body: JSON.stringify({
          expiry_hours: newExpiry.value ? Number(newExpiry.value) : null, download_limit: newLimit.valueAsNumber,
        }),
      });
      if (!response.ok && response.status !== 409 && response.status !== 400) throw new Error("Update failed.");
      await load();
      status.textContent = response.ok ? "Changes saved. The same share link keeps working."
        : response.status === 409 ? "This link has already ended, so it can't be changed."
          : "Someone used the link in the meantime. Check the limit and try again.";
    } catch {
      status.textContent = "Could not save the changes. Try again.";
    } finally {
      button.disabled = false;
    }
  });
  // Revoking can't be undone, so it takes a second click.
  let revokeTimer;
  function resetRevoke() {
    clearTimeout(revokeTimer);
    revokeButton.textContent = "Revoke link";
    revokeTimer = undefined;
  }
  revokeButton.addEventListener("click", async () => {
    if (!revokeTimer) {
      revokeButton.textContent = "Revoke for good?";
      status.textContent = "Revoking can't be undone. Click again to turn the link off.";
      revokeTimer = setTimeout(() => {
        resetRevoke();
        status.textContent = "";
      }, 8000);
      return;
    }
    resetRevoke();
    revokeButton.disabled = true;
    try {
      const response = await fetch(`${path}/revoke`, {method: "POST", headers});
      if (!response.ok) throw new Error("Revoke failed.");
      revokeButton.hidden = limits.hidden = true;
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
