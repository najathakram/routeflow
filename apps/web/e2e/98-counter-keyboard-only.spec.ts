/**
 * W-1502 PR2: a counter sale rung with the KEYBOARD ONLY (98).
 *   scan 2 items (type + Enter) -> answer "who's buying" with Tab + Enter -> empty Enter moves to the payment ->
 *   type the cash tender -> first Enter ARMS (no sale yet) -> second Enter completes -> receipt with the right figures.
 * No page.click / locator.click / locator.fill / mouse after page.goto: every step is page.keyboard, and the focus
 * moves are the app's own (a Tab search for the Walk-in button is a keyboard move too). A capture-phase listener counts
 * any click carrying a pointer position (detail > 0, which a keyboard "click" never has) and the spec fails on one.
 * Money is read from the API (list prices) and the screen (the running total), never hard-coded, and checked to the cent.
 *
 * LOCAL LANE ONLY, same guards and cleanup as 72: the tenant is put on the in_store_shipping_retailer profile (counter
 * on) and restored row-for-row in afterAll; the one counter sale lands on the approved test tenant.
 */
import { test, expect, type Page } from "@playwright/test";
import { setTenantCookie } from "./helpers/auth";
import { TENANT_SLUG } from "./helpers/constants";
import { apiBase, operatorAccessToken } from "./helpers/api";
import {
  applyBusinessProfile,
  localTarget,
  readApiCapability,
  restoreFulfilmentConfig,
  snapshotFulfilmentConfig,
  type FulfilmentSnapshot,
  waitForApiCapability,
} from "./helpers/local-fulfilment-profile";

const BASE = process.env.PLAYWRIGHT_BASE_URL ?? "";
const target = () => localTarget(apiBase(BASE));
let before: FulfilmentSnapshot | null = null;
let capabilityBefore: unknown = null;

test.beforeAll(async () => {
  before = await snapshotFulfilmentConfig(target());
  capabilityBefore = await readApiCapability(target());
  await applyBusinessProfile(target(), before, "in_store_shipping_retailer");
});

test.afterAll(async () => {
  test.setTimeout(120_000);
  if (!before) return;
  const restored = await restoreFulfilmentConfig(target(), before);
  expect(restored, "the tenant's fulfilment config is back exactly as it was").toBe(true);
  await waitForApiCapability(target(), capabilityBefore, 60_000);
});

/** "$1,234.56" (or "Total $1,234.56 ...") -> 123456. The FIRST money figure in the text. */
const centsOf = (text: string): number => {
  const m = /\$\s?([\d,]+\.\d{2})/.exec(text);
  if (!m) throw new Error(`no money figure in "${text}"`);
  return Math.round(parseFloat(m[1].replace(/,/g, "")) * 100);
};
const dollars = (cents: number) => (cents / 100).toFixed(2);

/** The 2 sellable fixture products and their list prices, discovered over the API (never hard-coded). */
async function discover(page: Page) {
  await page.goto("/orders");
  const token = await operatorAccessToken(page);
  const api = `${apiBase(page.url())}/api/v1`;
  const headers = { authorization: `Bearer ${token}`, "x-tenant-slug": TENANT_SLUG };
  const res = await page.request.get(`${api}/products`, { headers, params: { limit: "50" } });
  const rows: any[] = ((await res.json()) as any)?.data ?? [];
  const sellable = rows.filter(
    (p) =>
      p?.isActive !== false &&
      /^[0-9A-Za-z-]{4,}$/.test(String(p?.sku ?? "")) &&
      Number(p?.pricePerUnit) > 0,
  );
  expect(
    sellable.length,
    "the tenant needs 2 active priced products with a SKU",
  ).toBeGreaterThanOrEqual(2);
  return sellable.slice(0, 2).map((p) => ({
    sku: String(p.sku),
    name: String(p.name),
    cents: Math.round(Number(p.pricePerUnit) * 100),
  }));
}

/** Tab (keyboard only) until the focused element's accessible text matches; fails after `max` presses. */
async function tabTo(page: Page, label: RegExp, key = "Tab", max = 20) {
  for (let i = 0; i < max; i++) {
    const text = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      return `${el?.getAttribute("aria-label") ?? ""} ${el?.textContent ?? ""}`.trim();
    });
    if (label.test(text)) return;
    await page.keyboard.press(key);
  }
  throw new Error(`no keyboard stop matching ${label} within ${max} ${key} presses`);
}

test.describe("W-1502 PR2: keyboard-only counter sale @ 1440", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("scan x2, empty Enter to pay, tender, armed double Enter, receipt", async ({
    page,
    context,
  }) => {
    await setTenantCookie(context, BASE);
    const products = await discover(page);
    const listTotal = products.reduce((s, p) => s + p.cents, 0);

    await page.addInitScript(() => {
      (window as any).__pointerClicks = 0;
      window.addEventListener(
        "click",
        (e) => {
          if ((e as MouseEvent).detail > 0) (window as any).__pointerClicks++;
        },
        true,
      );
    });
    await page.goto("/orders/counter-sale");

    // 1-2. the scan box takes focus by itself; each code is typed and ended with Enter
    const scanField = page.getByLabel("Scan or search items");
    await expect(scanField).toBeFocused({ timeout: 15_000 });
    const items = page.getByRole("list", { name: "Items" }).getByRole("listitem");
    for (const [i, p] of products.entries()) {
      await page.keyboard.type(p.sku);
      await page.keyboard.press("Enter");
      await expect(items).toHaveCount(i + 1, { timeout: 15_000 });
      await expect(scanField).toBeFocused(); // ready for the next scan with no mouse
    }

    // "who's buying": Tab to Walk-in and press Enter (a button, so Enter is its click)
    await tabTo(page, /^Walk-in$/, "Shift+Tab");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("counter-buyer-choice")).toHaveAttribute("data-kind", "walk-in");

    // 3. an empty Enter in the scan box moves to the payment (after the human pause the till requires)
    if (!(await scanField.evaluate((el) => el === document.activeElement))) {
      await tabTo(page, /Scan or search items/);
    }
    await page.waitForTimeout(250);
    await page.keyboard.press("Enter");
    const tender = page.getByLabel("Amount tendered");
    await expect(tender).toBeFocused();

    // 4. type the cash tender: $150 over the total (a bill or more over arms the Enter), and read the change due
    const totalCents = centsOf(await page.getByTestId("running-total").innerText());
    expect(totalCents, "the screen total is the two list prices (this tenant adds no tax)").toBe(
      listTotal,
    );
    const over = 15_000;
    await page.keyboard.type(dollars(totalCents + over));
    await expect(page.getByTestId("change-due")).toHaveText(`Change $${dollars(over)}`);

    // 5. armed double Enter: the first only arms, the second completes
    await page.keyboard.press("Enter");
    await expect(page.getByText("Press Enter again to complete the sale.")).toBeVisible({
      timeout: 5_000,
    });
    await expect(page.getByTestId("counter-sale-receipt")).toHaveCount(0);
    await page.keyboard.press("Enter");

    // 6. the receipt: the right figures to the cent
    const receipt = page.getByTestId("counter-sale-receipt");
    await expect(receipt).toBeVisible({ timeout: 20_000 });
    expect(centsOf(await page.getByTestId("receipt-total").innerText())).toBe(totalCents);
    expect(centsOf(await page.getByTestId("receipt-paid").innerText())).toBe(totalCents); // Paid is the sale, the rest is Change
    expect(centsOf(await page.getByTestId("receipt-change").innerText())).toBe(over);
    for (const p of products) await expect(receipt).toContainText(p.name);

    expect(
      await page.evaluate(() => (window as any).__pointerClicks),
      "no pointer click happened anywhere in the sale",
    ).toBe(0);
  });
});
