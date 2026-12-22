/**
 * W-1870 saved invoice feel: the keyboard path. Read-only: nothing is saved or sent (dialogs are cancelled).
 * Adjust prices: Escape closes it and focus returns to the control that opened it. Record payment opens on its
 * first field, not the Close X. The More menu opens with the house motion class set. Edit is a client-side link.
 * Needs the `test` tenant to hold an open (SENT/PARTIAL/OVERDUE) saved invoice; the test skips when it holds none.
 * Written without a local run (no e2e stack on this machine); CI runs it.
 */
import { test, expect } from "@playwright/test";

async function openSavedInvoice(page: import("@playwright/test").Page) {
  await page.goto("/invoices");
  const link = page.locator("a[href^='/invoices/']:not([href$='/new'])").first();
  await link.waitFor({ timeout: 15_000 }).catch(() => undefined);
  if ((await link.count()) === 0) test.skip(true, "no saved invoice on the test tenant");
  await link.click();
  await expect(page.getByTestId("invoice-action-bar")).toBeVisible({ timeout: 15_000 });
}

test.describe("saved invoice keyboard path (W-1870)", () => {
  test("Escape leaves Adjust prices and focus returns to the opener", async ({ page }) => {
    await openSavedInvoice(page);
    const adjust = page.getByRole("button", { name: "Adjust prices" });
    if ((await adjust.count()) === 0) test.skip(true, "invoice not adjustable");
    await adjust.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("#adjust-prices-panel")).toBeVisible();
    await expect(page.locator("#adjust-prices-panel input[type='number']").first()).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.locator("#adjust-prices-panel")).toHaveCount(0);
    await expect(adjust).toBeFocused();
  });

  test("Record payment opens on its first field, and Escape returns focus", async ({ page }) => {
    await openSavedInvoice(page);
    const record = page.getByRole("button", { name: "Record payment" }).first();
    if ((await record.count()) === 0) test.skip(true, "invoice takes no payment");
    await record.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Close" })).not.toBeFocused();
    await expect(dialog.locator(":focus")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(record).toBeFocused();
  });

  test("the More menu opens with the house animation classes", async ({ page }) => {
    await openSavedInvoice(page);
    await page.getByRole("button", { name: "More actions" }).click();
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    await expect(menu).toHaveClass(/animate-in/);
  });

  test("Edit is a client-side navigation, not a full page load", async ({ page }) => {
    await openSavedInvoice(page);
    const edit = page.getByRole("link", { name: /^Edit/ }).first();
    if ((await edit.count()) === 0) test.skip(true, "invoice not editable");
    await page.evaluate(() => ((window as any).__spaMarker = true));
    await edit.click();
    await expect(page).toHaveURL(/\/edit|\/orders\//);
    expect(await page.evaluate(() => (window as any).__spaMarker)).toBe(true);
  });
});

test.describe("new sale draft restore (W-1870)", () => {
  test("Restore focuses Dismiss, and Dismiss hands focus to the page heading", async ({ page }) => {
    const customer = "E2E Fixture Deli Three";
    const product = "E2E Fixture Case Default";
    await page.goto("/invoices/new");
    await page.getByRole("button", { name: /^new invoice/i }).click();
    await page.getByPlaceholder(/search customers/i).fill(customer);
    await page.getByText(customer, { exact: true }).first().click();
    await page.getByPlaceholder(/scan barcode, or type product name/i).fill(product);
    await page
      .getByRole("listbox")
      .getByRole("option", { name: /E2E-FIX-CASEDEFAULT/i })
      .click();
    await expect(page.locator(`input[value="${product}"]`)).toBeVisible();
    // Leave without saving, then come back: the draft is offered.
    await page.goto("/orders");
    await page.goto("/invoices/new");
    await page.getByRole("button", { name: "Restore" }).click();
    await expect(page.locator(`input[value="${product}"]`)).toBeVisible();
    // After Restore the banner's Dismiss button holds focus (never a field: that would open the product list).
    const dismiss = page
      .getByRole("region", { name: "Unsaved invoice" })
      .getByRole("button", { name: "Dismiss" });
    const dismissHasFocus = () =>
      dismiss.evaluate((el) => el === document.activeElement && el !== document.body);
    for (const [wait, at] of [
      [50, 50],
      [250, 300],
      [700, 1000],
    ] as const) {
      await page.waitForTimeout(wait);
      expect(await dismissHasFocus(), `focus is not on Dismiss at ${at} ms`).toBe(true);
    }
    // Dismiss hands focus to the page heading: never a field, so no list opens and no keyboard rises.
    await page.keyboard.press("Enter");
    const heading = page.locator("h1[data-page-heading]");
    for (const [wait, at] of [
      [50, 50],
      [250, 300],
      [700, 1000],
    ] as const) {
      await page.waitForTimeout(wait);
      await expect(heading, `focus is not on the heading at ${at} ms`).toBeFocused();
      await expect(
        page.locator('[aria-expanded="true"][role="combobox"], [role="listbox"]:visible'),
      ).toHaveCount(0);
    }
  });
});
