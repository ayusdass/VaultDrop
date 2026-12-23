import {uploadFile} from "./upload-transfer.mjs";
import {thumbnail} from "./bundle.mjs";
import {suggestPassword} from "./password.mjs";
import {preloadCleaner, sanitizeFile} from "./metadata.mjs";
import {detectViewType, MAX_FILES, NOTE_TYPE, normalizeRecipient, VIEW_MAX_BYTES} from "./file-types.mjs";
import qrcode from "./vendor/qrcode-generator-2.0.4.mjs";
import {indexedStore, shareList} from "./my-shares.mjs";

const form = document.querySelector("#upload-form");
const fileInput = document.querySelector("#file");
const uploadButton = document.querySelector("#upload-button");
const status = document.querySelector("#status");
const share = document.querySelector("#share");
const shareLink = document.querySelector("#share-link");
const manageLink = document.querySelector("#manage-link");
const expiry = document.querySelector("#expiry"); // The fieldset around the choices.
const limit = document.querySelector("#limit");
const progressPanel = document.querySelector("#upload-progress");
const progressBar = document.querySelector("#progress-bar");
const progressDetail = document.querySelector("#progress-detail");
const buttonProgress = document.querySelector("#button-progress");
const TICK_MS = 700; // Lets the button fill and draw its tick (styles.css) before the link replaces the form.
const report = document.querySelector("#metadata-report");
const reportStatus = document.querySelector("#metadata-status");
const reportList = document.querySelector("#file-list");
const viewOnlyToggle = document.querySelector("#view-only");
const viewEligibility = document.querySelector("#view-eligibility");
const recipientSettings = document.querySelector("#recipient-settings");
const recipient = document.querySelector("#recipient-label");
const limitLabel = document.querySelector("#limit-label");
const limitNote = document.querySelector("#limit-note");
const shareNote = document.querySelector("#share-note");
const passwordToggle = document.querySelector("#password-toggle");
const passwordSettings = document.querySelector("#password-settings");
const passwordInput = document.querySelector("#share-password");
const challenge = document.querySelector("#upload-challenge");
const notifyToggle = document.querySelector("#notify-toggle");
const notifySettings = document.querySelector("#notify-settings");
const notifyEmail = document.querySelector("#notify-email");
const notifyWebhook = document.querySelector("#notify-webhook");
const emailAvailable = notifySettings.dataset.email === "on";
const shareAnother = document.querySelector("#share-another");
const nativeShare = document.querySelector("#native-share");
const qrCanvas = document.querySelector("#share-qr");
const noteToggle = document.querySelector("#mode-note");
const noteText = document.querySelector("#note-text");
const MIN_PASSWORD_LENGTH = 4;
let uploading = false;

// Uploads resume only while this tab stays open, so confirm before leaving mid-upload.
window.addEventListener("beforeunload", event => {
  if (uploading) event.preventDefault();
});
let challengeToken = "";
let challengeChannel;
let submitWhenVerified = false;

let startChallenge;
if (challenge) {
  const openChallenge = document.querySelector("#open-challenge");
  const captchaStatus = document.querySelector("#captcha-status");
  openChallenge.addEventListener("click", () => startChallenge());
  startChallenge = () => {
    submitWhenVerified = true;
    challengeToken = "";
    challengeChannel?.close();
    const nonce = crypto.randomUUID().replaceAll("-", "");
    challengeChannel = new BroadcastChannel("vaultdrop-captcha-" + nonce);
    challengeChannel.onmessage = ({data}) => {
      if (data?.type !== "vaultdrop-turnstile" || typeof data.token !== "string") return;
      challengeToken = data.token;
      challenge.dataset.state = challengeToken ? "verified" : "failed";
      captchaStatus.textContent = challengeToken
        ? "Upload verified."
        : "Verification failed. Open a new check to try again.";
      openChallenge.hidden = Boolean(challengeToken);
      challengeChannel.close();
      if (challengeToken && submitWhenVerified) form.requestSubmit();
    };
    window.open(`/challenge#${nonce}`, "_blank", "noopener,noreferrer");
    challenge.dataset.state = "waiting";
    captchaStatus.textContent = "Finish the quick check in the new tab. Your link is created as soon as it passes.";
    openChallenge.hidden = false;
  };
}

function updatePasswordOptions() {
  passwordSettings.hidden = !passwordToggle.checked;
  passwordInput.disabled = !passwordToggle.checked;
  passwordInput.required = passwordToggle.checked;
}
passwordInput.addEventListener("input", () => passwordInput.setCustomValidity(""));
passwordToggle.addEventListener("change", () => {
  if (!passwordToggle.checked) clearPassword();
  updatePasswordOptions();
});

const showPassword = document.querySelector("#show-password");
const passwordResult = document.querySelector("#password-result");
let sharePassword = ""; // Kept only while the finished share is on screen.

function revealPassword(visible) {
  passwordInput.type = visible ? "text" : "password";
  showPassword.textContent = visible ? "Hide" : "Show";
  showPassword.setAttribute("aria-pressed", String(visible));
}
function clearPassword() {
  passwordInput.value = "";
  revealPassword(false);
}
showPassword.addEventListener("click", () => revealPassword(passwordInput.type === "password"));
document.querySelector("#suggest-password").addEventListener("click", () => {
  passwordInput.value = suggestPassword();
  passwordInput.setCustomValidity("");
  revealPassword(true);
  passwordInput.focus();
});

function updateNotifyOptions() {
  const enabled = notifyToggle.checked && !notifyToggle.disabled;
  notifySettings.hidden = !enabled;
  document.querySelector("#notify-email-field").hidden = !emailAvailable;
  notifyEmail.disabled = !enabled || !emailAvailable;
  notifyWebhook.disabled = !enabled;
  notifyEmail.required = enabled && emailAvailable && !notifyWebhook.value;
  notifyWebhook.required = enabled && !emailAvailable;
}
notifyToggle.addEventListener("change", updateNotifyOptions);
notifyWebhook.addEventListener("input", updateNotifyOptions);

let selection;
let approvedFile;
let approvedViewType;

function updateViewOptions() {
  const enabled = viewOnlyToggle.checked && !viewOnlyToggle.disabled;
  recipientSettings.hidden = !enabled;
  recipient.disabled = !enabled;
  recipient.required = enabled;
  if (noteToggle.checked) {
    limitLabel.textContent = "Reads allowed";
    limitNote.textContent = "With 1, only the first person to open the link can read the note.";
    return;
  }
  if (selected.length > 1) {
    limitLabel.textContent = "Sessions allowed";
    limitNote.textContent = "Each session gives up to 15 minutes to save files. With 1, only the first session can open the link.";
    return;
  }
  limitLabel.textContent = enabled ? "Views allowed" : "Downloads allowed";
  limitNote.textContent = enabled
    ? "Choose a limit of 1 to burn the link after its first view."
    : "Choose a limit of 1 to burn the link after its first download.";
}

viewOnlyToggle.addEventListener("change", updateViewOptions);

// CSS shows the fields for the chosen mode.
function syncMode() {
  updateViewOptions();
  uploadButton.disabled = noteToggle.checked ? !noteText.value.trim() : !approvedFile;
}
for (const radio of form.elements.mode) {
  radio.addEventListener("change", () => {
    submitWhenVerified = false;
    form.classList.add("mode-anim"); // CSS plays the switch animation only after a real switch.
    syncMode();
  });
}
// The pill stretches as it slides, but only after a real choice.
expiry.addEventListener("change", () => expiry.classList.add("pill-anim"));

// Phones start with the extra options folded away. CSS keeps them open on wider screens.
const moreOptions = document.querySelector("#more-options");
function showOptions(open) {
  form.classList.toggle("options-open", open);
  moreOptions.setAttribute("aria-expanded", open);
}
moreOptions.addEventListener("click", () => showOptions(!form.classList.contains("options-open")));
// A folded field can't take focus, so unfold when one of them stops the upload.
form.addEventListener("invalid", event => {
  if (event.target.closest("#option-group")) showOptions(true);
}, true);
noteText.addEventListener("input", () => {
  if (noteToggle.checked) uploadButton.disabled = !noteText.value.trim();
});
for (const button of form.querySelectorAll("[data-step]")) {
  button.addEventListener("click", () => {
    if (!limit.disabled) limit.stepUp(Number(button.dataset.step));
  });
}
recipient.addEventListener("input", () => recipient.setCustomValidity(""));

function displayProgress(percent, speed) {
  progressBar.value = percent;
  const rate = speed >= 1_000_000
    ? `${(speed / 1_000_000).toFixed(1)} MB/s`
    : `${Math.round(speed / 1000)} kB/s`;
  progressDetail.textContent = `${percent}% · ${rate}`;
  buttonProgress.dataset.text = progressDetail.textContent;
  uploadButton.style.setProperty("--progress", percent / 100);
}

function clearLinks() {
  share.hidden = true;
  sharePassword = "";
  for (const link of [shareLink, manageLink]) {
    link.removeAttribute("href");
    link.textContent = "";
  }
}

const picker = fileInput.closest(".file-picker");
const pickerAction = document.querySelector("#picker-action");
const selectionError = document.querySelector("#selection-error");
const total = document.querySelector("#selection-total");
const maxBytes = Number(fileInput.dataset.maxBytes);
let selected = [];
syncMode(); // The browser may restore the Note choice on back navigation.

function formatSize(bytes) {
  if (bytes < 1000) return `${bytes} B`;
  const unit = bytes < 1_000_000 ? 1000 : 1_000_000;
  return `${Number((bytes / unit).toFixed(2))} ${unit === 1000 ? "KB" : "MB"}`;
}

document.querySelector("#picker-hint").textContent = `Up to ${MAX_FILES} files · ${formatSize(maxBytes)} total`;

function showSelectionError(message) {
  selectionError.textContent = message;
  selectionError.hidden = !message;
}

function addFiles(files) {
  if (!files.length || fileInput.disabled) return;
  // After a successful share, the next selection starts a new link.
  const previous = share.hidden ? selected : [];
  if (previous.length + files.length > MAX_FILES) {
    showSelectionError(`Choose up to ${MAX_FILES} files per link. No files were added.`);
    return;
  }
  const next = previous.concat(files.map(original => ({original})));
  if (next.reduce((sum, item) => sum + item.original.size, 0) > maxBytes) {
    showSelectionError(`Choose up to ${formatSize(maxBytes)} in total. No files were added.`);
    return;
  }
  preloadCleaner();
  reviewSelection(next);
}

fileInput.addEventListener("change", () => {
  const files = Array.from(fileInput.files);
  fileInput.value = ""; // The list owns the selection, including dropped and re-selected files.
  addFiles(files);
});

// Dropping or pasting works anywhere on the page. Without this, a file dropped beside the box replaces the page.
function acceptFiles(files) {
  if (form.hidden || fileInput.disabled) return;
  if (noteToggle.checked) document.querySelector("#mode-file").click();
  addFiles(files);
}
const hasFiles = event => event.dataTransfer?.types.includes("Files");
window.addEventListener("dragover", event => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  if (!fileInput.disabled) picker.classList.add("is-dragging");
});
window.addEventListener("dragleave", event => {
  if (!event.relatedTarget) picker.classList.remove("is-dragging");
});
window.addEventListener("drop", event => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  picker.classList.remove("is-dragging");
  if (Array.from(event.dataTransfer.items).some(item => item.webkitGetAsEntry?.()?.isDirectory)) {
    if (!fileInput.disabled) showSelectionError("Choose individual files instead of folders. No files were added.");
    return;
  }
  acceptFiles(Array.from(event.dataTransfer.files));
});
document.addEventListener("paste", event => {
  const files = Array.from(event.clipboardData?.files ?? []);
  // Copied text can come with a picture of itself. Leave that to the text field.
  if (!files.length || event.clipboardData.types.includes("text/plain")) return;
  event.preventDefault();
  acceptFiles(files);
});

function renderRow({original}, index) {
  const row = document.createElement("li");
  const info = document.createElement("div");
  const name = document.createElement("bdi");
  name.textContent = original.name;
  const size = document.createElement("small");
  size.textContent = formatSize(original.size);
  info.append(name, size);
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "remove-file";
  remove.textContent = "✕";
  remove.setAttribute("aria-label", `Remove ${original.name}`);
  remove.addEventListener("click", () => {
    reviewSelection(selected.filter((_, i) => i !== index));
    const next = reportList.children[Math.min(index, selected.length - 1)];
    (next?.querySelector("button") ?? fileInput).focus();
  });
  const summary = document.createElement("p");
  summary.className = "option-note";
  if (selected.length === 1) summary.setAttribute("role", "status");
  summary.textContent = "Checking metadata…";
  const progress = document.createElement("progress");
  progress.max = 100;
  progress.hidden = true;
  progress.setAttribute("aria-label", `Upload progress for ${original.name}`);
  row.append(info, remove, summary, progress);
  reportList.append(row);
  return summary;
}

function describeCheck(result) {
  const message = !result.checked
    ? "Metadata could not be checked for this file type. The file may still contain metadata."
    : result.removed.length ? "Removed: " + result.removed.join(", ") + "." : "No removable metadata found.";
  return result.note ? message + " " + result.note : message;
}

async function reviewSelection(items) {
  selection?.abort();
  const controller = new AbortController();
  selection = controller;
  selected = items;
  submitWhenVerified = false; // A check in progress was for the earlier selection.
  const multiple = items.length > 1;
  approvedFile = undefined;
  approvedViewType = undefined;
  viewOnlyToggle.checked = false;
  viewOnlyToggle.disabled = true;
  viewEligibility.hidden = !multiple;
  if (multiple) viewEligibility.textContent = "View-only works with a single image or PDF.";
  recipient.value = "";
  clearPassword();
  recipient.setCustomValidity("");
  updateViewOptions();
  uploadButton.disabled = true;
  clearLinks();
  progressPanel.hidden = true;
  status.textContent = "";
  showSelectionError("");
  reportList.replaceChildren();
  pickerAction.textContent = items.length ? "Add files" : "Choose files";
  report.hidden = !items.length;
  if (!items.length) return;

  const bytes = items.reduce((sum, item) => sum + item.original.size, 0);
  total.textContent = `${items.length} ${multiple ? "files" : "file"} · ${formatSize(bytes)} total`;
  reportStatus.textContent = "Checking metadata…";
  const summaries = items.map(renderRow);
  let blocked = false;
  let viewType;
  // Run one sanitizer at a time. Reuse completed checks when the selection changes.
  for (const [index, item] of items.entries()) {
    try {
      const result = item.result ?? await sanitizeFile(item.original, {signal: controller.signal});
      if (selection !== controller) return;
      if (!multiple) viewType = await detectViewType(result.file);
      else if (result.thumbnail === undefined) result.thumbnail = await thumbnail(result.file);
      if (selection !== controller) return;
      item.result = result;
      summaries[index].textContent = describeCheck(result);
    } catch (error) {
      if (selection !== controller) return;
      blocked = true;
      summaries[index].className = "check-error";
      summaries[index].textContent = error.message || "The metadata check could not finish.";
    }
  }
  if (blocked) {
    reportStatus.textContent = "Remove or fix the blocked files to continue.";
    return;
  }

  const cleaned = items.map(item => item.result);
  const size = cleaned.reduce((sum, result) => sum + result.file.size, 0);
  if (size > maxBytes) {
    reportStatus.textContent = `The cleaned files exceed ${formatSize(maxBytes)}. Choose smaller files.`;
    return;
  }
  const payload = multiple ? {items: cleaned, size} : cleaned[0].file;
  reportStatus.textContent = multiple ? "One link · Each file can be saved separately" : "";
  approvedFile = payload;
  approvedViewType = !multiple && payload.size <= VIEW_MAX_BYTES ? viewType : null;
  viewOnlyToggle.disabled = !approvedViewType;
  if (!multiple && !approvedViewType) {
    viewEligibility.textContent = viewType
      ? "View-only supports files up to 32 MiB. Use normal mode for this file."
      : "This file type must be shared in normal mode. View-only supports compatible images and PDFs.";
    viewEligibility.hidden = false;
  }
  uploadButton.disabled = false;
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const note = noteToggle.checked;
  if (uploadButton.disabled || (note ? !noteText.value.trim() : !approvedFile)) return;
  const password = passwordToggle.checked ? passwordInput.value : undefined;
  if (passwordToggle.checked && [...(password ?? "")].length < MIN_PASSWORD_LENGTH) {
    passwordInput.setCustomValidity(`Use at least ${MIN_PASSWORD_LENGTH} characters.`);
    passwordInput.reportValidity();
    return;
  }
  const viewOnly = !note && viewOnlyToggle.checked && Boolean(approvedViewType);
  let recipientLabel;
  if (viewOnly) {
    try {
      recipientLabel = normalizeRecipient(recipient.value);
    } catch (error) {
      recipient.setCustomValidity(error.message);
      recipient.reportValidity();
      return;
    }
  }
  const file = note ? new File([noteText.value], "note.txt", {type: NOTE_TYPE})
    : viewOnly && approvedFile.type !== approvedViewType
    ? new File([approvedFile], approvedFile.name, {type: approvedViewType})
    : approvedFile;
  if (!globalThis.crypto?.subtle) {
    status.textContent = "Encryption requires HTTPS or a localhost address.";
    return;
  }
  if (challenge && !challengeToken) {
    startChallenge();
    return;
  }
  submitWhenVerified = false;

  uploading = true;
  const hadFocus = form.contains(document.activeElement);
  fileInput.disabled = true;
  for (const button of reportList.querySelectorAll("button")) button.disabled = true;
  uploadButton.disabled = true;
  noteText.disabled = true;
  for (const radio of form.elements.mode) radio.disabled = true;
  expiry.disabled = true;
  limit.disabled = true;
  viewOnlyToggle.disabled = true;
  recipient.disabled = true;
  passwordToggle.disabled = true;
  passwordInput.disabled = true;
  notifyToggle.disabled = true;
  notifyEmail.disabled = true;
  notifyWebhook.disabled = true;
  const notifying = notifyToggle.checked;
  clearLinks();
  progressPanel.hidden = false;
  displayProgress(0, 0);
  uploadButton.classList.add("is-uploading");
  const bars = reportList.querySelectorAll("progress");
  for (const bar of bars) {
    bar.value = 0;
    bar.hidden = !file.items;
  }

  try {
    const {id, fragment, manageToken} = await uploadFile(file, {
      expiryHours: Number(form.elements.expires.value),
      downloadLimit: limit.valueAsNumber,
      viewOnly,
      note,
      recipientLabel,
      password,
      turnstileToken: challengeToken || undefined,
      notifyEmail: notifying && emailAvailable && notifyEmail.value || undefined,
      notifyWebhook: notifying && notifyWebhook.value || undefined,
      onStage(message) {
        status.textContent = message;
        buttonProgress.dataset.text = progressDetail.textContent; // Clears "Paused" on a retry.
      },
      onPause() {
        displayProgress(progressBar.value, 0);
        status.textContent = buttonProgress.dataset.text = "Paused, reconnecting…";
      },
      onFileProgress(position, bytes, confirmed) {
        const size = file.items[position].file.size;
        bars[position].value = confirmed && bytes === size ? 100 : Math.min(99, 100 * bytes / (size || 1));
      },
      onProgress(bytes, speed) {
        const percent = file.size ? Math.min(99, Math.floor(bytes / file.size * 100)) : 0;
        displayProgress(percent, speed);
      },
    });
    displayProgress(100, 0);
    progressDetail.textContent = buttonProgress.dataset.text = "100%";
    uploadButton.classList.add("is-done");
    const ticked = new Promise(resolve => setTimeout(resolve, TICK_MS));
    const link = new URL(`/f/${id}`, window.location.origin);
    link.hash = fragment;
    shareLink.href = link.href;
    const key = document.createElement("mark");
    key.textContent = link.hash;
    shareLink.replaceChildren(link.href.slice(0, -link.hash.length), key);
    const owner = new URL(`/manage/${id}`, window.location.origin);
    owner.hash = manageToken;
    manageLink.href = owner.href;
    manageLink.textContent = owner.href;
    const reads = limit.valueAsNumber;
    shareNote.textContent = note
      ? `Anyone with the full link can read the note. After ${reads === 1 ? "the first read" : `${reads} reads in total`}, the link stops working and the note is deleted.`
      : viewOnly
      ? "Anyone with the full link can open the watermarked view. Share it only with the intended recipient."
      : file.items ? "Opening the file list uses one session. Keep the tab open while saving files."
        : "Anyone with the full link can decrypt the file.";
    if (password) shareNote.textContent += " Send the password separately from the link.";
    sharePassword = password ?? "";
    passwordResult.hidden = !password;
    clearPassword();
    noteText.value = "";
    if (rememberToggle.checked) {
      const name = note ? "Secret note" : file.items
        ? `${file.items[0].file.name}${file.items.length > 1 ? ` and ${file.items.length - 1} more` : ""}`
        : file.name;
      const now = Date.now();
      const unit = note ? "read" : file.items ? "session" : viewOnly ? "view" : "download";
      await myShares.add({id, token: manageToken, name, size: file.size, createdAt: now,
        expiresAt: now + Number(form.elements.expires.value) * 3_600_000, limit: limit.valueAsNumber, unit})
        .then(showMyShares, () => { status.textContent = "The share was created but could not be saved to My shares."; });
    }
    drawQr(link.href);
    await ticked;
    // Show the result in place of the form so the same files can't be uploaded twice by accident.
    form.hidden = true;
    progressPanel.hidden = true;
    share.hidden = false;
    pickerAction.textContent = "Choose new files";
    status.textContent = note ? "Encrypted note uploaded."
      : file.items ? `Uploaded ${file.items.length} encrypted files.` : "Encrypted file uploaded.";
    // The result is shorter than the form, so a page scrolled to the button can end up past the links.
    share.querySelector(".success-check").scrollIntoView({block: "nearest", behavior: "instant"});
  } catch (error) {
    progressPanel.hidden = true;
    const messages = {
      403: "Complete a new upload verification and try again.",
      400: notifying ? "Check the notification email or webhook URL. Webhooks must be public HTTPS addresses." : "The upload could not be completed. Try again.",
      413: "This file exceeds the upload size limit.",
      429: "The upload quota or request limit is used up. Try again later.",
      507: "VaultDrop storage is currently full.",
    };
    status.textContent = messages[error.status] ?? "The upload could not be completed. Try again.";
  } finally {
    uploading = false;
    uploadButton.classList.remove("is-uploading", "is-done");
    uploadButton.style.removeProperty("--progress");
    fileInput.disabled = false;
    for (const button of reportList.querySelectorAll("button")) button.disabled = false;
    noteText.disabled = false;
    for (const radio of form.elements.mode) radio.disabled = false;
    expiry.disabled = false;
    limit.disabled = false;
    viewOnlyToggle.disabled = !approvedViewType;
    passwordToggle.disabled = false;
    notifyToggle.disabled = false;
    updateViewOptions();
    updatePasswordOptions();
    updateNotifyOptions();
    syncMode();
    // Disabling the focused button drops keyboard focus. Put it back for a retry.
    if (hadFocus && !form.hidden && document.activeElement === document.body) uploadButton.focus();
    if (challenge) {
      challengeToken = "";
      delete challenge.dataset.state;
      document.querySelector("#captcha-status").textContent = "";
    }
  }
});

function wireCopy(button, link, successMessage) {
  document.querySelector(button).addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(link.href);
      status.textContent = successMessage;
    } catch {
      status.textContent = "Select the link to copy it.";
    }
  });
}

wireCopy("#copy-button", shareLink, "Share link copied.");
document.querySelector("#copy-password").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(sharePassword);
    status.textContent = "Password copied.";
  } catch {
    status.textContent = `This browser blocked copying. Your password is ${sharePassword}`;
  }
});

function drawQr(text) {
  const code = qrcode(0, "M");
  code.addData(text);
  code.make();
  const modules = code.getModuleCount();
  const quiet = 4;
  const scale = 6;
  qrCanvas.width = qrCanvas.height = (modules + quiet * 2) * scale;
  const context = qrCanvas.getContext("2d");
  context.fillStyle = "#fff";
  context.fillRect(0, 0, qrCanvas.width, qrCanvas.height);
  context.fillStyle = "#000";
  for (let row = 0; row < modules; row += 1) {
    for (let col = 0; col < modules; col += 1) {
      if (code.isDark(row, col)) context.fillRect((col + quiet) * scale, (row + quiet) * scale, scale, scale);
    }
  }
}

nativeShare.hidden = typeof navigator.share !== "function";
nativeShare.addEventListener("click", async () => {
  try {
    await navigator.share({url: shareLink.href});
  } catch {
    // The person closed the share sheet.
  }
});

shareAnother.addEventListener("click", () => {
  qrCanvas.closest("details").open = false;
  reviewSelection([]);
  form.hidden = false;
  syncMode();
  (noteToggle.checked ? noteText : fileInput).focus();
});
wireCopy("#copy-manage", manageLink, "Manage link copied.");

const rememberToggle = document.querySelector("#remember-share");
const mySharesSection = document.querySelector("#my-shares");
const mySharesList = document.querySelector("#my-shares-list");
const myShares = shareList(indexedStore());
const shareDate = new Intl.DateTimeFormat(undefined, {dateStyle: "medium", timeStyle: "short"});

function showMyShares(entries) {
  mySharesList.replaceChildren(...entries.map(entry => {
    const item = document.createElement("li");
    const name = document.createElement("strong");
    name.textContent = entry.name;
    const facts = document.createElement("small");
    facts.textContent = `${formatSize(entry.size)} · Created ${shareDate.format(entry.createdAt)} · Expires ${shareDate.format(entry.expiresAt)}`;
    // Entries saved before limits were stored have no limit.
    if (Number.isInteger(entry.limit) && /^[a-z]+$/.test(entry.unit ?? "")) {
      facts.textContent += ` · ${entry.limit} ${entry.unit}${entry.limit === 1 ? "" : "s"} allowed`;
    }
    const manage = document.createElement("a");
    manage.className = "button secondary";
    // Built from the stored id and token so a stored value can never become another URL.
    manage.href = new URL(`/manage/${entry.id}#${entry.token}`, window.location.origin).href;
    manage.textContent = "Manage";
    manage.setAttribute("aria-label", `Manage ${entry.name}`);
    const remove = document.createElement("button");
    remove.className = "secondary";
    remove.type = "button";
    remove.textContent = "Remove";
    remove.setAttribute("aria-label", `Remove ${entry.name} from My shares`);
    remove.addEventListener("click", () => myShares.remove(entry.id).then(showMyShares));
    const details = document.createElement("div");
    details.append(name, facts);
    item.append(details, manage, remove);
    return item;
  }));
  mySharesSection.hidden = entries.length === 0;
}

document.querySelector("#clear-shares").addEventListener("click", async () => {
  await myShares.clear();
  rememberToggle.checked = false;
  showMyShares([]);
  status.textContent = "My shares was cleared and turned off on this device.";
});

// Storage can be blocked (private mode, disabled site data); the upload still works without it.
Promise.all([myShares.enabled(), myShares.load()]).then(([enabled, entries]) => {
  rememberToggle.checked = enabled;
  showMyShares(entries);
}, () => {
  rememberToggle.disabled = true;
  document.querySelector("#remember-note").textContent = "This browser blocks on-device storage, so My shares is unavailable.";
});
