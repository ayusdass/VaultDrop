import {readFile} from "node:fs/promises";
import {expect, test} from "@playwright/test";

async function share(page) {
  await page.locator("#upload-button").click();
  await expect(page.locator("#share-link")).toBeVisible({timeout: 60_000});
  return {
    link: await page.locator("#share-link").getAttribute("href"),
    manage: await page.locator("#manage-link").getAttribute("href"),
  };
}

test("a pasted file with a suggested password reaches the recipient", async ({page, browser}) => {
  await page.goto("/");
  await page.getByText("Secret note", {exact: true}).click();
  await page.evaluate(() => {
    const data = new DataTransfer();
    data.items.add(new File(["pasted"], "pasted.txt", {type: "text/plain"}));
    document.body.dispatchEvent(new ClipboardEvent("paste", {clipboardData: data, bubbles: true, cancelable: true}));
  });
  await expect(page.locator("#mode-file")).toBeChecked();
  await expect(page.locator("#file-list")).toContainText("pasted.txt");
  await page.getByLabel("Require a password").check();
  await page.locator("#suggest-password").click();
  const password = await page.locator("#share-password").inputValue();
  expect(password).toHaveLength(19);
  const {link} = await share(page);
  await expect(page.locator("#copy-password")).toBeVisible();

  const recipient = await (await browser.newContext()).newPage();
  await recipient.goto(link);
  await recipient.locator("#unlock-password").fill("wrong");
  await recipient.locator("#decrypt").click();
  await expect(recipient.locator("#status")).toContainText("Could not unlock");
  await recipient.locator("#unlock-password").fill(password);
  await recipient.locator("#decrypt").click();
  await expect(recipient.locator("#decrypted-file, #status").first()).toBeVisible();
  await expect(recipient.locator("#file-name")).toHaveText("pasted.txt");
});

test("a browser without direct saving warns first, then downloads a large file whole", async ({page, browser}) => {
  test.slow();
  const contents = Buffer.alloc(40_000_000, "vaultdrop-large-file-");
  await page.goto("/");
  await page.locator("#file").setInputFiles({name: "video.bin", mimeType: "application/octet-stream", buffer: contents});
  await expect(page.locator("#upload-button")).toBeEnabled();
  const {link, manage} = await share(page);

  const context = await browser.newContext({acceptDownloads: true});
  await context.addInitScript(() => Object.defineProperty(window, "showSaveFilePicker", {value: undefined}));
  const recipient = await context.newPage();
  await recipient.goto(link);
  await recipient.locator("#decrypt").click();
  await expect(recipient.locator("#status")).toContainText("This file is 40 MB");
  await page.goto(manage);
  await expect(page.locator("#share-state")).toContainText("0 of 1 downloads used");
  await recipient.locator("#decrypt").click();
  await expect(recipient.locator("#status")).toHaveText("File decrypted and ready to save.", {timeout: 60_000});
  await expect(recipient.locator("#download-progress")).toBeHidden();
  const [download] = await Promise.all([recipient.waitForEvent("download"), recipient.locator("#save-file").click()]);
  expect((await readFile(await download.path())).equals(contents)).toBe(true);
});

test("the owner gives a link more time and downloads, then revokes it", async ({page}) => {
  await page.goto("/");
  await page.locator("#file").setInputFiles({name: "a.txt", mimeType: "text/plain", buffer: Buffer.from("a")});
  await expect(page.locator("#upload-button")).toBeEnabled();
  await page.getByLabel("Remember in My shares on this device").check();
  const {link, manage} = await share(page);
  await page.goto(manage);
  await page.locator("#new-limit").fill("5");
  await page.locator("#new-expiry").getByText("7 days").click();
  await page.getByRole("button", {name: "Save changes"}).click();
  await expect(page.locator("#status")).toContainText("Changes saved");
  await expect(page.locator("#share-state")).toContainText("0 of 5 downloads used");
  await expect(page.getByRole("radio", {name: "Keep"})).toBeChecked();

  await page.goto("/");
  await expect(page.locator("#my-shares-list")).toContainText("5 downloads allowed");

  await page.goto(manage);
  await page.locator("#revoke").click();
  expect((await page.request.get(link)).status()).toBe(200);
  await page.locator("#revoke").click();
  await expect(page.locator("#status")).toHaveText("Share link revoked.");
  expect((await page.request.get(link)).status()).toBe(404);
});

test("the light and dark switch is remembered on other pages", async ({page}) => {
  await page.emulateMedia({colorScheme: "light"});
  await page.goto("/");
  const html = page.locator("html");
  await expect(html).toHaveAttribute("data-theme", "light");
  await page.getByRole("switch", {name: "Dark mode"}).click();
  await expect(html).toHaveAttribute("data-theme", "dark");
  await page.goto("/privacy");
  await expect(html).toHaveAttribute("data-theme", "dark");
  await expect(page.getByRole("switch", {name: "Dark mode"})).toBeChecked();
});

test("on a phone, a folded option that needs fixing unfolds", async ({page}) => {
  await page.setViewportSize({width: 390, height: 664});
  await page.goto("/");
  await page.locator("#file").setInputFiles({name: "a.txt", mimeType: "text/plain", buffer: Buffer.from("a")});
  await expect(page.locator("#upload-button")).toBeEnabled();
  await expect(page.locator("#password-toggle")).toBeHidden();
  await page.locator("#more-options").click();
  await page.getByLabel("Require a password").check();
  await page.locator("#more-options").click();
  await page.locator("#upload-button").click();
  await expect(page.locator("#share-password")).toBeFocused();
});
