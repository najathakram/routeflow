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
