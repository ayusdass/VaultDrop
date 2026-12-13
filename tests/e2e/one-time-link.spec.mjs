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
