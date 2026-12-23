import {readFile} from "node:fs/promises";
import {expect, test} from "@playwright/test";

// Without the File System Access API, download.js decrypts into memory and saves
// through an <a download>, which Playwright can capture.
function useInMemorySave(page) {
  return page.addInitScript(() => Object.defineProperty(window, "showSaveFilePicker", {value: undefined}));
}

test("a one-time link decrypts once and is refused on second use", async ({browser, page, request}) => {
  const contents = `VaultDrop end-to-end check ${Date.now()}\n`;

  await page.goto("/");
  await page.locator("#file").setInputFiles({
    name: "one-time.txt", mimeType: "text/plain", buffer: Buffer.from(contents),
  });
  await expect(page.locator("#upload-button")).toBeEnabled();
  await expect(page.locator("#limit")).toHaveValue("1");
  await page.locator("#upload-button").click();

  const shareLink = page.locator("#share-link");
  await expect(shareLink).toBeVisible({timeout: 30_000});
  const url = new URL(await shareLink.getAttribute("href"));
  expect(url.hash.length).toBeGreaterThan(1);
  const id = url.pathname.split("/").pop();

  // The recipient opens the link in a separate browser profile.
  const recipient = await browser.newContext({acceptDownloads: true});
  const first = await recipient.newPage();
  await useInMemorySave(first);
  await first.goto(url.href);
  await first.locator("#decrypt").click();
  await expect(first.locator("#status")).toHaveText("File decrypted and ready to save.");
  await expect(first.locator("#file-name")).toHaveText("one-time.txt");
  const [download] = await Promise.all([first.waitForEvent("download"), first.locator("#save-file").click()]);
  expect(download.suggestedFilename()).toBe("one-time.txt");
  expect(await readFile(await download.path(), "utf8")).toBe(contents);

  // Second use: the share page and the ciphertext are both refused.
  const second = await recipient.newPage();
  const response = await second.goto(url.href);
  expect(response.status()).toBe(404);
  await expect(second.getByRole("heading", {level: 1})).toHaveText("This link is no longer available");
  expect((await request.get(`/api/files/${id}/download`)).status()).toBe(404);
  await recipient.close();
});

test("a secret note with 2 reads opens twice and is refused on the third", async ({browser, page, request}) => {
  const text = `VaultDrop note check ${Date.now()}`;

  await page.goto("/");
  await page.getByText("Secret note", {exact: true}).click();
  await expect(page.locator("#mode-note")).toBeChecked();
  await expect(page.locator("#limit-label")).toHaveText("Reads allowed");
  await expect(page.locator("#limit")).toHaveValue("1");
  await page.locator("#note-text").fill(text);
  await page.locator("#limit").fill("2");
  await page.locator("#upload-button").click();

  const shareLink = page.locator("#share-link");
  await expect(shareLink).toBeVisible({timeout: 30_000});
  const url = new URL(await shareLink.getAttribute("href"));
  const id = url.pathname.split("/").pop();

  // Two friends open the same link; each read spends one.
  const recipient = await browser.newContext();
  for (const notice of [
    "This note can be opened 1 more time with the same link. Copy it before you close this tab.",
    "This note has been opened and the link no longer works. Copy it before you close this tab.",
  ]) {
    const reader = await recipient.newPage();
    await reader.goto(url.href);
    await reader.locator("#decrypt").click();
    await expect(reader.locator("#note-text")).toHaveText(text);
    await expect(reader.locator("#file-notice")).toHaveText(notice);
  }

  const third = await recipient.newPage();
  expect((await third.goto(url.href)).status()).toBe(404);
  expect((await request.get(`/api/files/${id}/download`)).status()).toBe(404);
  await recipient.close();
});
