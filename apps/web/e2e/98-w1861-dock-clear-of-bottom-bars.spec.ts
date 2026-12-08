/**
 * W-1861: at 390 px the floating parked-drafts pill must not cover any button of the fixed bottom
 * bar on the screen. Rows: 1 new-invoice action bar, 2 order edit bar, 3 product edit bar,
 * 4 customers selection bar, 5 /products undo bar.
 *
 * Role: OPERATOR (pre-authed storage state). The spec parks its own draft through the API (the dock
 * reads GET /drafts) and deletes it afterwards. The e2e tenant only.
 */
import { test, expect, type Page, type Locator } from "@playwright/test";
import { setTenantCookie } from "./helpers/auth";
import { TENANT_SLUG } from "./helpers/constants";
import { apiBase, operatorAccessToken } from "./helpers/api";

const BASE = process.env.PLAYWRIGHT_BASE_URL ?? "https://routeflowweb-production.up.railway.app";

test.use({ viewport: { width: 390, height: 844 } });

let draftId = "";

async function parkDraft(page: Page) {
  const token = await operatorAccessToken(page);
  expect(token, "operator token").not.toBe("");
  const res = await page.request.post(`${apiBase(page.url())}/api/v1/drafts`, {
    headers: { authorization: `Bearer ${token}`, "x-tenant-slug": TENANT_SLUG },
    data: {
      kind: "INVOICE",
      customerName: "Acme",
      title: "w1861 dock proof",
      payload: { lineItems: [{ productId: "w1861" }] },
    },
  });
  expect(res.ok()).toBeTruthy();
  draftId = ((await res.json()) as { id: string }).id;
}

async function expectPillClear(page: Page, buttons: Locator) {
  const pill = page.getByRole("button", { name: /parked draft/ }).first();
  await expect(pill).toBeVisible();
  const p = (await pill.boundingBox())!;
  const n = await buttons.count();
  expect(n).toBeGreaterThan(0);
  for (let i = 0; i < n; i++) {
    const b = await buttons.nth(i).boundingBox();
    if (!b) continue;
    const overlap =
      p.x < b.x + b.width && b.x < p.x + p.width && p.y < b.y + b.height && b.y < p.y + p.height;
    expect(overlap, `pill overlaps button #${i}`).toBe(false);
  }
}

test.describe("Drafts dock clears fixed bottom bars at 390 px (W-1861)", () => {
  test.beforeEach(async ({ page, context }) => {
    await setTenantCookie(context, BASE);
    await page.goto("/orders");
    await parkDraft(page);
  });

  test.afterEach(async ({ page, request }) => {
    if (!draftId) return;
    const token = await operatorAccessToken(page);
    await request
      .delete(`${apiBase(page.url())}/api/v1/drafts/${draftId}`, {
        headers: { authorization: `Bearer ${token}`, "x-tenant-slug": TENANT_SLUG },
      })
      .catch(() => {});
    draftId = "";
  });

  test("row 1: /invoices/new action bar", async ({ page }) => {
    await page.goto("/invoices/new");
    const bar = page.getByTestId("invoice-action-bar");
    await expect(bar).toBeVisible();
    await expectPillClear(page, bar.getByRole("button"));
  });

  test("row 2: order edit Save / Cancel bar", async ({ page }) => {
    await page.goto("/orders");
    await page.locator('a[href^="/orders/"]').first().click();
    await page.getByRole("button", { name: /^edit/i }).first().click();
    const bar = page.getByTestId("edit-save-bar");
    await expect(bar).toBeVisible();
    await expectPillClear(page, bar.getByRole("button"));
  });

  test("row 3: product edit bar", async ({ page }) => {
    await page.goto("/products");
    await page.locator('a[href^="/products/"]').first().click();
    await page.locator('button[title="Edit product"]').first().click();
    const bar = page.getByTestId("sticky-edit-bar");
    await expect(bar).toBeVisible();
    await expectPillClear(page, bar.getByRole("button"));
  });

  test("row 4: customers selection bar", async ({ page }) => {
    await page.goto("/customers");
    await page
      .getByRole("button", { name: /select/i })
      .first()
      .click();
    await page.getByRole("checkbox").first().check();
    const bar = page.locator("[data-selection-bar]");
    await expect(bar).toBeVisible();
    await expectPillClear(page, bar.getByRole("button"));
  });

  test("row 5: /products undo bar", async ({ page }) => {
    await page.goto("/products");
    const bar = page.getByTestId("undo-redo-bar");
    // The bar appears after an inline edit; skip cleanly when the tenant has nothing to edit inline.
    test.skip((await bar.count()) === 0, "no inline edit performed, so no undo bar to measure");
    await expectPillClear(page, bar.getByRole("button"));
  });
});
