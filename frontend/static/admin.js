const form = document.querySelector("#sign-in");
const input = document.querySelector("#token");
const status = document.querySelector("#status");
const controls = document.querySelector("#controls");
const refresh = document.querySelector("#refresh");
const rows = document.querySelector("#reports");
const table = document.querySelector("#report-table");
const empty = document.querySelector("#empty");
const date = new Intl.DateTimeFormat(undefined, {dateStyle: "medium", timeStyle: "short"});
// Kept in memory only, so closing or reloading the tab signs out.
let headers = null;

async function load() {
  refresh.disabled = true;
  try {
    const response = await fetch("/api/admin/reports", {headers});
    if (response.status === 404) {
      headers = null;
      controls.hidden = true;
      form.hidden = false;
      status.textContent = "That admin token is not valid.";
      return;
    }
    if (!response.ok) throw new Error("Could not load reports.");
    const {shares} = await response.json();
    rows.replaceChildren(...shares.map(renderRow));
    table.hidden = shares.length === 0;
    empty.hidden = shares.length !== 0;
    form.hidden = true;
    controls.hidden = false;
    status.textContent = "";
  } catch {
    status.textContent = "Could not load reports. Try again.";
  } finally {
    refresh.disabled = false;
  }
}

function renderRow(share) {
  const row = document.createElement("tr");
  const link = document.createElement("code");
  link.textContent = share.file_id;
  row.insertCell().append(link);
  for (const value of [share.reports, share.reasons.join(", "), date.format(new Date(share.last_reported)), share.state]) {
    row.insertCell().textContent = value;
  }
  const action = row.insertCell();
  if (share.state === "available" || share.state === "unavailable") {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "danger";
    button.textContent = "Revoke";
    button.setAttribute("aria-label", `Revoke share ${share.file_id}`);
    button.addEventListener("click", () => revoke(share.file_id, button));
    action.append(button);
  }
  return row;
}

async function revoke(fileId, button) {
  button.disabled = true;
  try {
    const response = await fetch(`/api/admin/shares/${fileId}/revoke`, {method: "POST", headers});
    if (!response.ok) throw new Error("Revoke failed.");
    await load();
    status.textContent = `Share ${fileId} revoked.`;
  } catch {
    button.disabled = false;
    status.textContent = "Could not revoke the share. Try again.";
  }
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  headers = {Authorization: `Bearer ${input.value}`};
  input.value = "";
  load();
});
refresh.addEventListener("click", load);
