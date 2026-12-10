import {uploadFile} from "./upload-transfer.mjs";
import {sanitizeFile} from "./metadata.mjs";
import {detectViewType, normalizeRecipient, VIEW_MAX_BYTES} from "./file-types.mjs";

const form = document.querySelector("#upload-form");
const fileInput = document.querySelector("#file");
const uploadButton = document.querySelector("#upload-button");
const status = document.querySelector("#status");
const share = document.querySelector("#share");
const shareLink = document.querySelector("#share-link");
const manageLink = document.querySelector("#manage-link");
const expiry = document.querySelector("#expiry");
const limit = document.querySelector("#limit");
const progressPanel = document.querySelector("#upload-progress");
const progressBar = document.querySelector("#progress-bar");
const progressDetail = document.querySelector("#progress-detail");
const report = document.querySelector("#metadata-report");
const reportStatus = document.querySelector("#metadata-status");
const reportList = document.querySelector("#metadata-removed");
const reportNote = document.querySelector("#metadata-note");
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
let challengeToken = "";
let challengeChannel;

const uploadGuide = document.querySelector("#upload-guide");
const guideDismissedKey = "vaultdrop-upload-guide-dismissed";
try {
  uploadGuide.open = localStorage.getItem(guideDismissedKey) !== "1";
} catch {
  uploadGuide.open = true;
}
uploadGuide.addEventListener("toggle", () => {
  if (uploadGuide.open) return;
  try {
    localStorage.setItem(guideDismissedKey, "1");
  } catch {
    // The guide still works when browser storage is unavailable.
  }
});
document.querySelector("#dismiss-upload-guide").addEventListener("click", () => {
  uploadGuide.open = false;
  fileInput.focus();
});

if (challenge) {
  const openChallenge = document.querySelector("#open-challenge");
  const captchaStatus = document.querySelector("#captcha-status");
  openChallenge.addEventListener("click", () => {
    challengeToken = "";
    challengeChannel?.close();
    const nonce = crypto.randomUUID().replaceAll("-", "");
    challengeChannel = new BroadcastChannel("vaultdrop-captcha-" + nonce);
    challengeChannel.onmessage = ({data}) => {
      if (data?.type !== "vaultdrop-turnstile" || typeof data.token !== "string") return;
      challengeToken = data.token;
      captchaStatus.textContent = challengeToken
        ? "Upload verified."
        : "Verification failed. Open a new check to try again.";
      challengeChannel.close();
    };
    window.open(`/challenge#${nonce}`, "_blank", "noopener,noreferrer");
    captchaStatus.textContent = "Finish verification in the new tab.";
  });
}

function updatePasswordOptions() {
  passwordSettings.hidden = !passwordToggle.checked;
  passwordInput.disabled = !passwordToggle.checked;
  passwordInput.required = passwordToggle.checked;
}
passwordToggle.addEventListener("change", () => {
  if (!passwordToggle.checked) passwordInput.value = "";
  updatePasswordOptions();
});

let selection;
let approvedFile;
let approvedViewType;

function updateViewOptions() {
  const enabled = viewOnlyToggle.checked && !viewOnlyToggle.disabled;
  recipientSettings.hidden = !enabled;
  recipient.disabled = !enabled;
  recipient.required = enabled;
  limitLabel.textContent = enabled ? "Views allowed" : "Downloads allowed";
  limitNote.textContent = enabled
    ? "Choose a limit of 1 to burn the link after its first view."
    : "Choose a limit of 1 to burn the link after its first download.";
}

viewOnlyToggle.addEventListener("change", updateViewOptions);
recipient.addEventListener("input", () => recipient.setCustomValidity(""));

function displayProgress(percent, speed) {
  progressBar.value = percent;
  const rate = speed >= 1_000_000
    ? `${(speed / 1_000_000).toFixed(1)} MB/s`
    : `${Math.round(speed / 1000)} kB/s`;
  progressDetail.textContent = `${percent}% · ${rate}`;
}

function clearLinks() {
  share.hidden = true;
  for (const link of [shareLink, manageLink]) {
    link.removeAttribute("href");
    link.textContent = "";
  }
}

fileInput.addEventListener("change", async () => {
  selection?.abort();
  const controller = new AbortController();
  selection = controller;
  approvedFile = undefined;
  approvedViewType = undefined;
  viewOnlyToggle.checked = false;
  viewOnlyToggle.disabled = true;
  viewEligibility.hidden = true;
  recipient.value = "";
  passwordInput.value = "";
  recipient.setCustomValidity("");
  updateViewOptions();
  uploadButton.disabled = true;
  clearLinks();
  progressPanel.hidden = true;
  status.textContent = "";
  reportList.replaceChildren();
  reportList.hidden = true;
  reportNote.hidden = true;

  const original = fileInput.files[0];
  report.hidden = !original;
  if (!original) return;
  reportStatus.textContent = "Checking metadata…";

  try {
    const result = await sanitizeFile(original, {signal: controller.signal});
    const viewType = await detectViewType(result.file);
    if (selection !== controller) return;
    if (!result.checked) {
      reportStatus.textContent = "Metadata could not be checked for this file type. The file may still contain metadata.";
    } else if (result.removed.length) {
      reportStatus.textContent = "Removed metadata";
      for (const field of result.removed) {
        const item = document.createElement("li");
        item.textContent = field;
        reportList.append(item);
      }
      reportList.hidden = false;
    } else {
      reportStatus.textContent = "No removable metadata found.";
    }
    if (result.note) {
      reportNote.textContent = result.note;
      reportNote.hidden = false;
    }
    approvedFile = result.file;
    approvedViewType = result.file.size <= VIEW_MAX_BYTES ? viewType : null;
    viewOnlyToggle.disabled = !approvedViewType;
    if (!approvedViewType) {
      viewEligibility.textContent = viewType
        ? "View-only supports files up to 32 MiB. Use normal mode for this file."
        : "This file type must be shared in normal mode. View-only supports compatible images and PDFs.";
      viewEligibility.hidden = false;
    }
    uploadButton.disabled = false;
  } catch (error) {
    if (selection === controller) {
      reportStatus.textContent = error.message || "The metadata check could not finish.";
      reportNote.textContent = "This file is blocked until it can be cleaned.";
      reportNote.hidden = false;
    }
  }
});

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!approvedFile) return;
  if (challenge && !challengeToken) {
    status.textContent = "Complete upload verification before creating the link.";
    return;
  }
  const password = passwordToggle.checked ? passwordInput.value : undefined;
  if (passwordToggle.checked && !password) return;
  const viewOnly = viewOnlyToggle.checked && Boolean(approvedViewType);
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
  const file = viewOnly && approvedFile.type !== approvedViewType
    ? new File([approvedFile], approvedFile.name, {type: approvedViewType})
    : approvedFile;
  if (!globalThis.crypto?.subtle) {
    status.textContent = "Encryption requires HTTPS or a localhost address.";
    return;
  }

  fileInput.disabled = true;
  uploadButton.disabled = true;
  expiry.disabled = true;
  limit.disabled = true;
  viewOnlyToggle.disabled = true;
  recipient.disabled = true;
  passwordToggle.disabled = true;
  passwordInput.disabled = true;
  clearLinks();
  progressPanel.hidden = false;
  displayProgress(0, 0);

  try {
    const {id, fragment, manageToken} = await uploadFile(file, {
      expiryHours: Number(expiry.value),
      downloadLimit: limit.valueAsNumber,
      viewOnly,
      recipientLabel,
      password,
      turnstileToken: challengeToken || undefined,
      onStage(message) {
        status.textContent = message;
      },
      onPause() {
        displayProgress(progressBar.value, 0);
        status.textContent = "Paused, reconnecting…";
      },
      onProgress(bytes, speed) {
        const percent = file.size ? Math.min(99, Math.floor(bytes / file.size * 100)) : 0;
        displayProgress(percent, speed);
      },
    });
    const link = new URL(`/f/${id}`, window.location.origin);
    link.hash = fragment;
    shareLink.href = link.href;
    shareLink.textContent = link.href;
    const owner = new URL(`/manage/${id}`, window.location.origin);
    owner.hash = manageToken;
    manageLink.href = owner.href;
    manageLink.textContent = owner.href;
    shareNote.textContent = viewOnly
      ? "Anyone with the full link can open the watermarked view. Share it only with the intended recipient."
      : "Anyone with the full link can decrypt the file.";
    if (password) shareNote.textContent += " Send the password separately from the link.";
    passwordInput.value = "";
    share.hidden = false;
    progressBar.value = 100;
    progressDetail.textContent = "100%";
    status.textContent = "Encrypted file uploaded.";
  } catch (error) {
    progressPanel.hidden = true;
    const messages = {
      403: "Complete a new upload verification and try again.",
      413: "This file exceeds the upload size limit.",
      429: "The upload quota or request limit is used up. Try again later.",
      507: "VaultDrop storage is currently full.",
    };
    status.textContent = messages[error.status] ?? "The upload could not be completed. Try again.";
  } finally {
    fileInput.disabled = false;
    uploadButton.disabled = false;
    expiry.disabled = false;
    limit.disabled = false;
    viewOnlyToggle.disabled = !approvedViewType;
    passwordToggle.disabled = false;
    updateViewOptions();
    updatePasswordOptions();
    if (challenge) {
      challengeToken = "";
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
wireCopy("#copy-manage", manageLink, "Manage link copied.");
