import {expect, test} from "@playwright/test";

const progress = button => button.evaluate(element => element.style.getPropertyValue("--progress"));

async function chooseFile(page) {
  await page.goto("/");
  await page.locator("#file").setInputFiles({name: "a.txt", mimeType: "text/plain", buffer: Buffer.from("hello")});
  await expect(page.locator("#upload-button")).toBeEnabled();
}

test("the button holds at 99% until the server confirms, then ticks and resets", async ({page}) => {
  let confirm;
  const confirmed = new Promise(resolve => { confirm = resolve; });
  await page.route("**/api/uploads/*/complete", async route => { await confirmed; await route.continue(); });
  await chooseFile(page);
  // Like browsers without scroll anchoring, which stay scrolled past the shorter result.
  await page.evaluate(() => { document.documentElement.style.overflowAnchor = "none"; });
  const button = page.locator("#upload-button");
  const overlay = page.locator("#button-progress");
  const before = await button.boundingBox();
  await button.click();

  await expect(overlay).toHaveAttribute("data-text", /^99% · /);
  await expect(button).toHaveClass("is-uploading");
  expect(await progress(button)).toBe("0.99");
  const during = await button.boundingBox();
  expect([during.width, during.height]).toEqual([before.width, before.height]);

  confirm();
  await expect(button).toHaveClass("is-uploading is-done");
  await expect(overlay).toHaveAttribute("data-text", "100%");
  await expect(page.locator("#share-link")).toBeInViewport();
  await expect(page.locator("#status")).toBeInViewport({ratio: 1});

  await page.locator("#share-another").click();
  await page.getByRole("button", {name: "More"}).click();
  await expect(page.locator("#limit")).toHaveValue("2");
  await expect(button).toHaveText("Create link");
  await expect(button).toHaveClass("");
  expect(await progress(button)).toBe("");
  await expect(page.locator("#button-progress")).toHaveCSS("opacity", "0");
});

test("the button pauses, resets after an error, and a retry succeeds", async ({page}) => {
  let failure = "abort";
  await page.route("**/api/uploads/*/complete", async route => {
    if (failure === "abort") {
      failure = 400;
      await route.abort();
    } else if (failure === 400) {
      failure = null;
      await route.fulfill({status: 400, json: {detail: "Refused"}});
    } else await route.continue();
  });
  await chooseFile(page);
  const button = page.locator("#upload-button");
  await button.focus();
  await page.keyboard.press("Enter");

  await expect(page.locator("#button-progress")).toHaveAttribute("data-text", "Paused, reconnecting…");
  expect(await progress(button)).toBe("0.99");

  await expect(page.locator("#status")).toHaveText("The upload could not be completed. Try again.");
  await expect(button).toBeEnabled();
  await expect(button).toHaveClass("");
  expect(await progress(button)).toBe("");
  await expect(page.locator("#button-progress")).toHaveCSS("opacity", "0");
  await expect(button).toBeFocused();

  await page.keyboard.press("Enter");
  await expect(page.locator("#share-link")).toBeVisible();
});
