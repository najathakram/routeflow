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

async function expectPillClear(page: Page, bar: Locator) {
  await expect(bar).toBeVisible();
  // Every control of the bar: buttons plus the selection bar's select-all label / checkbox.
  const buttons = bar.locator("button, label, input, a");
  expect(await buttons.count()).toBeGreaterThan(0);
  const pill = page.getByRole("button", { name: /parked draft/ }).first();
  await expect(pill).toBeVisible();
  // Let the ResizeObserver publish the inset and the dock settle.
  await page.waitForTimeout(300);
  const p = (await pill.boundingBox())!;
  // The dock also sits wholly above the bar itself, not just clear of its buttons.
  const bb = (await bar.boundingBox())!;
  expect(p.y + p.height, "pill bottom is above the bar top").toBeLessThanOrEqual(bb.y);
  let measured = 0;
  for (let i = 0; i < (await buttons.count()); i++) {
    const b = await buttons.nth(i).boundingBox();
    if (!b) continue;
    measured++;
    const overlap =
      p.x < b.x + b.width && b.x < p.x + p.width && p.y < b.y + b.height && b.y < p.y + p.height;
    expect(overlap, `pill ${JSON.stringify(p)} overlaps button #${i} ${JSON.stringify(b)}`).toBe(
      false,
    );
  }
  expect(measured).toBeGreaterThan(0);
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
    await page.getByRole("button", { name: /^new invoice/i }).click();
    await expectPillClear(page, page.getByTestId("invoice-action-bar"));
  });

  test("row 2: order edit Save / Cancel bar", async ({ page }) => {
    // The seeded order is delivered, so its items are locked. A DRAFT order opens straight in edit mode.
    const token = await operatorAccessToken(page);
    const api = apiBase(page.url());
    const headers = { authorization: `Bearer ${token}`, "x-tenant-slug": TENANT_SLUG };
    const list = async (path: string) => {
      const res = await page.request.get(`${api}/api/v1/${path}?limit=1`, { headers });
      expect(res.ok(), `GET ${path}`).toBeTruthy();
      const body = (await res.json()) as { data?: { id: string }[] } | { id: string }[];
      return Array.isArray(body) ? body : (body.data ?? []);
    };
    const [customer] = await list("customers");
    const [product] = await list("products");
    expect(customer && product, "the e2e tenant has a customer and a product").toBeTruthy();
    const created = await page.request.post(`${api}/api/v1/orders`, {
      headers,
      data: {
        customerId: customer.id,
        status: "DRAFT",
        items: [{ productId: product.id, qty: 1 }],
      },
    });
    expect(created.ok(), `POST /orders ${created.status()}`).toBeTruthy();
    const orderId = ((await created.json()) as { id: string }).id;
    try {
      await page.goto(`/orders/${orderId}`);
      await expectPillClear(page, page.getByTestId("edit-save-bar"));
    } finally {
      await page.request.delete(`${api}/api/v1/orders/${orderId}`, { headers }).catch(() => {});
    }
  });

  test("row 3: product edit bar", async ({ page }) => {
    await page.goto("/products");
    await page.locator('a[href^="/products/"]').first().click();
    await page.locator('button[title="Edit product"]').first().click();
    await expectPillClear(page, page.getByTestId("sticky-edit-bar"));
  });

  test("row 4: customers selection bar", async ({ page }) => {
    await page.goto("/customers");
    // Below md the Select action lives in the page's "more" menu.
    await page.getByRole("button", { name: /more/i }).first().click();
    await page.getByRole("menuitem", { name: "Select" }).click();
    await page.getByRole("checkbox").first().check();
    await expectPillClear(page, page.locator("[data-selection-bar]"));
  });

  test("row 5: /products undo bar after a real inline edit", async ({ page }) => {
    await page.goto("/products");
    await page.getByRole("button", { name: "Quick Edit" }).click();
    const cell = page.getByRole("button", { name: /^E2E-FIX-/ }).first();
    await cell.click();
    const input = page.locator("input:focus");
    const old = await input.inputValue();
    await input.fill(`${old}X`);
    await input.press("Enter");
    const bar = page.getByTestId("undo-redo-bar");
    try {
      await expectPillClear(page, bar);
    } finally {
      await bar.getByTitle("Undo last change").click();
    }
  });
});
