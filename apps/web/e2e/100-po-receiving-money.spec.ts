/**
 * W-2356 (lead queue item 19, part 2): receiving a purchase order moves the right money and stock.
 *
 * Screens: /purchase-orders/:id (lines, total, receipts) and /purchase-orders/:id/receive (the receive page).
 * What a receive changes (InventoryService.receivePurchaseOrder -> postPoReceipt): the PO line's qtyReceived and the
 * PO status (SENT -> PARTIAL -> RECEIVED), one PURCHASE stock movement per line (accepted quantity at the line's
 * per-piece unitCost), the product's currentStock, and its averageCost (weighted average, 4dp, nextAverageCost in
 * apps/api/src/inventory/costing.ts). It creates NO vendor bill and never changes the PO line total, which was fixed
 * at creation as roundMoney(qty x unitCost) (buildPOLine in @routeflow/pricing).
 *
 * Arranged through the API: a supplier, a product with 10 pieces on hand at an average cost of 2.50 (one manual
 * purchase), and one PO line of 7 x 3.333. The line total is 23.33 (23.331 rounded to cents); the shown 2dp unit cost
 * ($3.33 x 7 = 23.31) must never be what the page totals. The UI then receives 3 (a partial) and the remaining 4,
 * and the spec proves after each step that stock and average cost are what the API's own rule gives, and that a
 * second receive of a fully received order is refused and leaves stock alone.
 *
 * LOCAL LANE ONLY (lead 12-18): the receipts, stock movements and lot have no delete path, so this never runs
 * against a live site (playwright.config.ts registers it inside isLocalOnlyLane).
 * Tenant: the approved e2e-routeflow test tenant only (helpers/constants assertTestTenant). Role: operator session.
 * Cleanup in afterAll: the product is archived (DELETE /products/:id) and the supplier is deactivated. What stays: the
 * received PO with its receipts, the stock movements and the stock lot, and the deactivated supplier row.
 */

import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import { roundMoney } from "@routeflow/pricing";
import { setTenantCookie } from "./helpers/auth";
import { TENANT_SLUG, HAS_E2E_SEED, SEED_SKIP_REASON } from "./helpers/constants";
import { apiBase, operatorAccessToken } from "./helpers/api";
import { isLocalOnlyLane } from "../lib/local-fulfilment-guard";

const BASE = process.env.PLAYWRIGHT_BASE_URL ?? "";
const RUN = `${Date.now()}`;
const SUPPLIER_NAME = `E2E PO Money Supplier ${RUN}`;
const PRODUCT_NAME = `E2E PO Money Product ${RUN}`;

const START_STOCK = 10;
const START_COST = 2.5;
const ORDER_QTY = 7;
const UNIT_COST = 3.333;
const FIRST_RECEIPT = 3;
const SECOND_RECEIPT = ORDER_QTY - FIRST_RECEIPT;

/** Mirrors apps/web/lib/formatting.ts `fmt` (USD, thousands separator, 2 decimals). */
function usd(n: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(n);
}

/** apps/api costing.ts nextAverageCost: weighted average, held to 4 decimals. */
function nextAverage(stock: number, avg: number, qty: number, unitCost: number): number {
  return Math.round(((stock * avg + qty * unitCost) / (stock + qty)) * 10_000) / 10_000;
}

type Headers = { authorization: string; "x-tenant-slug": string };

interface PoJson {
  id: string;
  poNumber: string;
  status: string;
  totalAmount: string | number;
  items: Array<{
    id: string;
    qtyOrdered: string | number;
    qtyReceived: string | number;
    unitCost: string | number;
    totalCost: string | number;
  }>;
}

interface Fixture {
  api: string;
  headers: Headers;
  supplierId: string;
  productId: string;
  poId: string;
  lineId: string;
  lineTotal: number;
}

let fixture: Fixture | null = null;
let cleanup: { api: string; headers: Headers; productId?: string; supplierId?: string } | null =
  null;

async function mustOk(res: { ok(): boolean; status(): number }, what: string): Promise<void> {
  expect(res.ok(), `${what} returned ${res.status()}`).toBe(true);
}

async function openPo(page: Page, poId: string): Promise<void> {
  await page.goto(`/purchase-orders/${poId}`);
  await expect(page.getByTestId("po-total")).toBeVisible({ timeout: 15_000 });
}

/** Arranged once per run (the first test to need it), cleaned in afterAll. */
async function arrange(page: Page, request: APIRequestContext): Promise<Fixture> {
  if (fixture) return fixture;
  const token = await operatorAccessToken(page);
  expect(
    token,
    "no operator token in localStorage: operator storageState stale or setup did not run",
  ).toBeTruthy();
  const headers: Headers = { authorization: `Bearer ${token}`, "x-tenant-slug": TENANT_SLUG };
  const api = apiBase(page.url());
  cleanup = { api, headers };

  const supplierRes = await request.post(`${api}/api/v1/suppliers`, {
    headers,
    data: { name: SUPPLIER_NAME },
  });
  await mustOk(supplierRes, "POST /suppliers");
  const supplier: { id: string } = await supplierRes.json();
  cleanup.supplierId = supplier.id;

  const productRes = await request.post(`${api}/api/v1/products`, {
    headers,
    data: { name: PRODUCT_NAME, unit: "unit", pricePerUnit: "20.00" },
  });
  await mustOk(productRes, "POST /products");
  const product: { id: string } = await productRes.json();
  cleanup.productId = product.id;

  // Known starting position: 10 pieces at an average cost of 2.50 (a manual purchase on an empty product).
  await mustOk(
    await request.post(`${api}/api/v1/inventory/movements/purchase`, {
      headers,
      data: { productId: product.id, quantity: START_STOCK, unitCost: START_COST },
    }),
    "POST /inventory/movements/purchase",
  );

  const poRes = await request.post(`${api}/api/v1/inventory/purchase-orders`, {
    headers,
    data: {
      supplierId: supplier.id,
      items: [{ productId: product.id, qty: ORDER_QTY, unitCost: UNIT_COST }],
    },
  });
  await mustOk(poRes, "POST /inventory/purchase-orders");
  const created: { id: string } = await poRes.json();
  // A DRAFT order takes no goods: mark it sent through the route the "Mark sent" button uses.
  await mustOk(
    await request.post(`${api}/api/v1/inventory/purchase-orders/${created.id}/send`, { headers }),
    "POST /inventory/purchase-orders/:id/send",
  );

  const po = await readPo(request, api, headers, created.id);
  expect(po.items).toHaveLength(1);
  // The stored line is priced through the shared rounding: 7 x 3.333 = 23.331 -> 23.33.
  const lineTotal = roundMoney(ORDER_QTY * UNIT_COST);
  // A literal, so a regression in the shared rounding cannot pass both sides.
  expect(lineTotal).toBe(23.33);
  expect(Number(po.items[0].totalCost)).toBe(lineTotal);
  expect(Number(po.totalAmount)).toBe(lineTotal);
  expect(Number(po.items[0].unitCost)).toBe(UNIT_COST);

  fixture = {
    api,
    headers,
    supplierId: supplier.id,
    productId: product.id,
    poId: created.id,
    lineId: po.items[0].id,
    lineTotal,
  };
  return fixture;
}

async function readPo(
  request: APIRequestContext,
  api: string,
  headers: Headers,
  id: string,
): Promise<PoJson> {
  const res = await request.get(`${api}/api/v1/inventory/purchase-orders/${id}`, { headers });
  await mustOk(res, "GET /inventory/purchase-orders/:id");
  return res.json();
}

async function readStock(
  request: APIRequestContext,
  f: Fixture,
): Promise<{ stock: number; avg: number }> {
  const res = await request.get(`${f.api}/api/v1/products/${f.productId}`, { headers: f.headers });
  await mustOk(res, "GET /products/:id");
  const p: { currentStock: string | number; averageCost: string | number | null } =
    await res.json();
  expect(p.averageCost, "averageCost is hidden or unset for this operator").not.toBeNull();
  return { stock: Number(p.currentStock), avg: Number(p.averageCost) };
}

/** Through the UI: PO page -> Receive -> type what arrives -> Confirm receipt -> back on the PO page. */
async function receiveInUi(page: Page, f: Fixture, arriving: number): Promise<void> {
  await openPo(page, f.poId);
  await page.getByRole("button", { name: "Receive", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/purchase-orders/${f.poId}/receive`));
  const input = page.getByLabel(`Arriving ${PRODUCT_NAME}`, { exact: true });
  await expect(input).toBeVisible({ timeout: 15_000 });
  await input.fill(String(arriving));
  await expect(page.getByTestId(/^accepted-/)).toHaveText(String(arriving));
  await page.getByRole("button", { name: "Confirm receipt" }).click();
  await expect(page).toHaveURL(new RegExp(`/purchase-orders/${f.poId}(\\?|$)`), {
    timeout: 20_000,
  });
  await expect(page.getByTestId("po-total")).toBeVisible({ timeout: 15_000 });
}

test.describe.serial("Purchase order receiving money (W-2356)", () => {
  test.skip(!HAS_E2E_SEED, SEED_SKIP_REASON); // tamper-ok: no seed on the nightly; skips with a reason

  test.beforeAll(() => {
    // Leaves a received PO, its receipts and stock movements behind: the local stack only, never a deployed host.
    if (!isLocalOnlyLane(process.env)) {
      throw new Error(
        "REFUSED: the PO receiving money spec runs only against the local stack, not CI or a deployed host",
      );
    }
  });

  test.beforeEach(async ({ context }) => {
    await setTenantCookie(context, BASE);
  });

  test.afterAll(async ({ playwright }) => {
    if (!cleanup) return;
    const ctx = await playwright.request.newContext();
    try {
      if (cleanup.productId) {
        await ctx
          .delete(`${cleanup.api}/api/v1/products/${cleanup.productId}`, {
            headers: cleanup.headers,
          })
          .catch(() => undefined);
      }
      if (cleanup.supplierId) {
        await ctx
          .patch(`${cleanup.api}/api/v1/suppliers/${cleanup.supplierId}/deactivate`, {
            headers: cleanup.headers,
          })
          .catch(() => undefined);
      }
    } finally {
      await ctx.dispose();
    }
  });

  test("the PO line and total on screen match the API: 7 x 3.333 totals 23.33, not 23.31", async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/purchase-orders");
    const f = await arrange(page, request);
    const po = await readPo(request, f.api, f.headers, f.poId);
    expect(po.status).toBe("SENT");

    await openPo(page, f.poId);
    await expect(page.getByTestId("po-total")).toHaveText(usd(Number(po.totalAmount)));
    const row = page
      .getByRole("region", { name: "Lines", exact: true })
      .getByRole("row")
      .filter({ hasText: PRODUCT_NAME });
    await expect(row).toHaveCount(1);
    // Cells: product, ordered, unit cost, received, [to come], on hand, line total.
    const cells = row.getByRole("cell");
    await expect(cells.first()).toContainText(PRODUCT_NAME);
    await expect(cells.nth(2)).toContainText(`$${Number(po.items[0].unitCost).toFixed(2)}`);
    await expect(cells.last()).toHaveText(usd(Number(po.items[0].totalCost)));
    // The total is the stored cents of the exact line, never the shown 2dp cost times the quantity.
    expect(Number(po.totalAmount)).not.toBe(roundMoney(ORDER_QTY * roundMoney(UNIT_COST)));
    await expect(page.getByText("No bill yet")).toBeVisible();
  });

  test("a partial receive of 3 raises stock by 3 and blends the average cost", async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/purchase-orders");
    const f = await arrange(page, request);
    const before = await readStock(request, f);
    expect(before).toEqual({ stock: START_STOCK, avg: START_COST });

    await receiveInUi(page, f, FIRST_RECEIPT);

    const after = await readStock(request, f);
    expect(after.stock).toBe(before.stock + FIRST_RECEIPT);
    expect(after.avg).toBe(nextAverage(before.stock, before.avg, FIRST_RECEIPT, UNIT_COST));

    const po = await readPo(request, f.api, f.headers, f.poId);
    expect(po.status).toBe("PARTIAL");
    expect(Number(po.items[0].qtyReceived)).toBe(FIRST_RECEIPT);
    // Receiving never rewrites what was ordered: line and PO totals are untouched, and no bill appears.
    expect(Number(po.items[0].totalCost)).toBe(f.lineTotal);
    expect(Number(po.totalAmount)).toBe(f.lineTotal);
    await expect(page.getByTestId("po-total")).toHaveText(usd(f.lineTotal));
    await expect(page.getByText("No bill yet")).toBeVisible();
    await expect(page.getByTestId("po-line-on-hand")).toContainText(String(after.stock));
    const receipt = page
      .getByRole("region", { name: "Receipts", exact: true })
      .getByRole("row")
      .filter({ hasText: PRODUCT_NAME });
    await expect(receipt).toHaveCount(1);
    await expect(receipt.getByRole("cell").nth(3)).toHaveText(String(FIRST_RECEIPT));
  });

  test("receiving the remaining 4 completes the order: stock is start + 7 and the average follows", async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/purchase-orders");
    const f = await arrange(page, request);
    const before = await readStock(request, f);
    expect(before.stock).toBe(START_STOCK + FIRST_RECEIPT);

    await receiveInUi(page, f, SECOND_RECEIPT);

    const after = await readStock(request, f);
    expect(after.stock).toBe(START_STOCK + ORDER_QTY);
    expect(after.avg).toBe(nextAverage(before.stock, before.avg, SECOND_RECEIPT, UNIT_COST));

    const po = await readPo(request, f.api, f.headers, f.poId);
    expect(po.status).toBe("RECEIVED");
    expect(Number(po.items[0].qtyReceived)).toBe(ORDER_QTY);
    expect(Number(po.totalAmount)).toBe(f.lineTotal);
    await expect(page.getByTestId("po-total")).toHaveText(usd(f.lineTotal));
    // W-3632: more can still arrive, so Receive stays.
    await expect(page.getByRole("button", { name: "Receive", exact: true })).toBeVisible();
  });

  test("a second receive of a fully received order is refused and stock does not double", async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/purchase-orders");
    const f = await arrange(page, request);
    const before = await readStock(request, f);
    expect(before.stock).toBe(START_STOCK + ORDER_QTY);

    // The page says nothing is left, and Confirm waits for a figure (W-3632).
    await page.goto(`/purchase-orders/${f.poId}/receive`);
    await expect(page.getByText("This order is already fully received.")).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByRole("button", { name: "Confirm receipt" })).toBeDisabled();

    // Without the "more than ordered" flag the API refuses a second receive, even under a fresh Idempotency-Key.
    const res = await request.post(`${f.api}/api/v1/inventory/purchase-orders/${f.poId}/receive`, {
      headers: { ...f.headers, "Idempotency-Key": `e2e-po-money-${RUN}-again` },
      data: { items: [{ id: f.lineId, receivedQty: ORDER_QTY }] },
    });
    expect(res.status()).toBe(400);

    const after = await readStock(request, f);
    expect(after).toEqual(before);
    const po = await readPo(request, f.api, f.headers, f.poId);
    expect(Number(po.items[0].qtyReceived)).toBe(ORDER_QTY);
  });
});
