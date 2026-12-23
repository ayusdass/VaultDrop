// The challenge opens with noopener. It sends only the CAPTCHA token over a
// random, one-use channel without access to the upload tab's DOM.
window.addEventListener("load", () => {
  const target = document.querySelector("#widget");
  const status = document.querySelector("#challenge-status");
  const channelName = window.location.hash.slice(1);
  if (window.opener || !/^[a-f0-9]{32}$/.test(channelName) || !window.turnstile) {
    status.textContent = "Verification could not start. Return to VaultDrop to try again.";
    return;
  }
  const channel = new BroadcastChannel("vaultdrop-captcha-" + channelName);
  const notify = (token) => channel.postMessage({type: "vaultdrop-turnstile", token});
  window.turnstile.render(target, {
    sitekey: target.dataset.sitekey,
    action: "upload",
    theme: document.documentElement.dataset.theme ?? "auto",
    callback(token) {
      notify(token);
      status.textContent = "Verification complete. Return to VaultDrop to finish your upload.";
      channel.close();
      window.close();
    },
    "error-callback": () => {
      notify("");
      status.textContent = "Verification failed. Return to VaultDrop to try again.";
      return true;
    },
  });
}, {once: true});
