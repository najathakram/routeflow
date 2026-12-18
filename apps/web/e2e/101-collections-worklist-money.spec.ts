/**
 * W-2356 (lead queue item 19, part 3): the collections worklist shows the right overdue money.
 *
 * Screen: /invoices?view=follow-up (the "Follow up" view, Overdue lens), fed by GET /collections/follow-up
 * (followUpWorklist). A row is one OVERDUE invoice that still owes: `balanceDue` = total - confirmed payments, rounded
 * to cents; `daysOverdue` = whole tenant days past the due day; the web prints "Overdue by N days" and fmt(balanceDue).
 * This spec arranges one customer with one sent invoice (3 x 6.665, a line that only rounds right through
 * @routeflow/pricing) whose due day is 45 days back (aging bucket b2, 31-60 days), then proves:
 *   (1) the API row equals roundMoney(invoice total) and sits in the b2 bucket;
 *   (2) the worklist row prints exactly that balance and "Overdue by N days";
 *   (3) a partial payment drops the row's balance by exactly the payment (API and screen);
 *   (4) paying the rest removes the customer from the worklist (a settled invoice is not overdue-owing);
 *   (5) Log contact from the row saves a CONTACT and the worklist's lastContact reflects it.
 *
 * Due date: POST /invoices accepts `dueDate` and `issueDate` (calendar days), so the past due day is set directly.
 * Tenant: the approved e2e-routeflow test tenant only (helpers/constants assertTestTenant). Role: operator session.
 * Cleanup in afterAll: DELETE /customers/:id?force=true (soft-deletes the customer and tombstones its login). The sent
 * invoice, its two payments and the contact entry have no delete endpoint; they stay on the removed customer, the same
 * residue 22-payment-truth and 99-statement-money take. LOCAL LANE ONLY for that reason (playwright.config.ts).
 */

import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import { agingBucketOf, roundMoney } from "@routeflow/pricing";
import { setTenantCookie } from "./helpers/auth";
import { TENANT_SLUG, HAS_E2E_SEED, SEED_SKIP_REASON } from "./helpers/constants";
import { apiBase, operatorAccessToken } from "./helpers/api";
import { isLocalOnlyLane } from "../lib/local-fulfilment-guard";

const BASE = process.env.PLAYWRIGHT_BASE_URL ?? "";
const RUN = `${Date.now()}`;
const CUSTOMER_NAME = `E2E Collections Money ${RUN}`;

const QTY = 3;
const UNIT_PRICE = 6.665;
const PARTIAL = 5;
const DAYS_BACK = 45;
const WORKLIST_PAGE = 50; // MAX_FOLLOW_UP_PAGE

/** Mirrors apps/web/lib/formatting.ts `fmt` (USD, thousands separator, 2 decimals). */
function usd(n: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(n);
}

/** A YYYY-MM-DD calendar day `n` days before today (UTC; the API's own daysOverdue is what the asserts read). */
function dayBack(n: number): string {
  return new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
}

type Headers = { authorization: string; "x-tenant-slug": string };

interface WorklistRow {
  invoiceId: string;
  customerId: string;
  balanceDue: number;
  pendingAmount: number;
  daysOverdue: number;
  lastContact: { channel: string | null; invoiceId?: string | null } | null;
}

interface Fixture {
  api: string;
  headers: Headers;
  customerId: string;
  invoiceId: string;
  invoiceNumber: string;
  invoiceTotal: number;
}

let fixture: Fixture | null = null;
let cleanup: { api: string; headers: Headers; ids: string[] } | null = null;
/** The invoice balance the tests have driven it to, in order (the tests are serial and share one invoice). */
let paidSoFar = 0;

async function openWorklist(page: Page): Promise<void> {
  await page.goto("/invoices?view=follow-up");
  await expect(page.getByRole("heading", { name: "Follow up" })).toBeVisible({ timeout: 15_000 });
}

async function mustOk(res: { ok(): boolean; status(): number }, what: string): Promise<void> {
  expect(res.ok(), `${what} returned ${res.status()}`).toBe(true);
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
  cleanup = { api, headers, ids: [] };

  const custRes = await request.post(`${api}/api/v1/customers`, {
    headers,
    data: { username: `e2e_coll_${RUN}`, businessName: CUSTOMER_NAME, contactName: "E2E Tester" },
  });
  await mustOk(custRes, "POST /customers");
  const customerId: string = (await custRes.json()).customer?.id;
  expect(customerId, "POST /customers carried no customer.id").toBeTruthy();
  cleanup.ids.push(customerId);

  const invoiceRes = await request.post(`${api}/api/v1/invoices`, {
    headers,
    data: {
      customerId,
      issueDate: dayBack(DAYS_BACK + 15),
      dueDate: dayBack(DAYS_BACK),
      items: [{ description: "E2E collections line", qty: QTY, unitPrice: UNIT_PRICE }],
    },
  });
  await mustOk(invoiceRes, "POST /invoices");
  const created: { id: string } = await invoiceRes.json();
  // A DRAFT invoice is not owed: issue it through the same route the Send button uses.
  await mustOk(
    await request.post(`${api}/api/v1/invoices/${created.id}/send`, { headers }),
    "POST /invoices/:id/send",
  );
  const invRes = await request.get(`${api}/api/v1/invoices/${created.id}`, { headers });
  await mustOk(invRes, "GET /invoices/:id");
  const inv: {
    invoiceNumber: string;
    subtotal: string | number;
    taxAmount: string | number;
    total: string | number;
  } = await invRes.json();
  // 3 x 6.665 = 19.995 -> 20.00 through the shared rounding, never the raw float product.
  expect(Number(inv.subtotal)).toBe(roundMoney(QTY * UNIT_PRICE));
  // A literal, so a regression in the shared rounding cannot pass both sides: 3 x 6.665 = 19.995 -> 20.00.
  expect(Number(inv.subtotal)).toBe(20);
  expect(Number(inv.total)).toBe(roundMoney(Number(inv.subtotal) + Number(inv.taxAmount)));
  expect(Number(inv.total), "the partial payment must leave a balance").toBeGreaterThan(PARTIAL);

  fixture = {
    api,
    headers,
    customerId,
    invoiceId: created.id,
    invoiceNumber: inv.invoiceNumber,
    invoiceTotal: Number(inv.total),
  };
  return fixture;
}

/** The customer's worklist row from the API (paged through the 50-row pages), or null when it is not listed. */
async function apiRow(request: APIRequestContext, f: Fixture): Promise<WorklistRow | null> {
  for (let offset = 0; offset < 1000; offset += WORKLIST_PAGE) {
    const res = await request.get(`${f.api}/api/v1/collections/follow-up`, {
      headers: f.headers,
      params: { limit: WORKLIST_PAGE, offset },
    });
    await mustOk(res, "GET /collections/follow-up");
    const page: { rows: WorklistRow[]; hasMore: boolean } = await res.json();
    const hit = page.rows.find((r) => r.invoiceId === f.invoiceId);
    if (hit) return hit;
    if (!page.hasMore) return null;
  }
  return null;
}

async function pay(request: APIRequestContext, f: Fixture, amount: number): Promise<void> {
  await mustOk(
    await request.post(`${f.api}/api/v1/invoices/${f.invoiceId}/payments`, {
      headers: f.headers,
      data: { amount, method: "CASH", status: "PAID" },
    }),
    "POST /invoices/:id/payments",
  );
  paidSoFar = roundMoney(paidSoFar + amount);
}

/** The customer's table row on the worklist; widens the batch to 50 and pages until it shows (or says so). */
async function findRow(page: Page, f: Fixture) {
  const row = page.getByRole("row").filter({ hasText: CUSTOMER_NAME });
  await page.getByLabel("Daily batch").selectOption("50");
  if ((await row.count()) === 0) {
    const showAll = page.getByRole("button", { name: /^Show all/ });
    if (await showAll.isVisible()) await showAll.click();
  }
  const next = page.getByRole("button", { name: `Next ${WORKLIST_PAGE}` });
  for (let i = 0; i < 20 && (await row.count()) === 0 && (await next.isVisible()); i++) {
    await next.click();
    await page.waitForLoadState("networkidle");
  }
  await expect(row, `worklist row for ${f.invoiceNumber}`).toHaveCount(1, { timeout: 15_000 });
  return row;
}

test.describe.configure({ mode: "serial" });

test.describe("Collections worklist money (W-2356)", () => {
  test.skip(!HAS_E2E_SEED, SEED_SKIP_REASON); // tamper-ok: no seed on the nightly; skips with a reason

  test.beforeAll(() => {
    // Leaves a sent invoice, its payments and a contact entry behind: the local stack only, never a deployed host.
    if (!isLocalOnlyLane(process.env)) {
      throw new Error(
        "REFUSED: the collections worklist money spec runs only against the local stack, not CI or a deployed host",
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
      for (const id of cleanup.ids) {
        await ctx
          .delete(`${cleanup.api}/api/v1/customers/${id}?force=true`, { headers: cleanup.headers })
          .catch(() => undefined);
      }
    } finally {
      await ctx.dispose();
    }
  });

  test("the overdue row prints the API's balance and days, in the 31-60 day bucket", async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openWorklist(page);
    const f = await arrange(page, request);
    const r = await apiRow(request, f);

    expect(r, "the overdue invoice is not on the worklist API").not.toBeNull();
    const row = r as WorklistRow;
    expect(row.customerId).toBe(f.customerId);
    expect(row.balanceDue).toBe(roundMoney(f.invoiceTotal));
    expect(row.pendingAmount).toBe(0);
    expect(agingBucketOf(row.daysOverdue)).toBe("b2");

    await openWorklist(page); // the invoice exists now: read the list fresh
    const tr = await findRow(page, f);
    // Cells: select, customer, invoice, due, overdue, owed, actions.
    const cells = tr.getByRole("cell");
    await expect(cells.nth(2)).toContainText(f.invoiceNumber);
    await expect(cells.nth(4)).toHaveText(`Overdue by ${row.daysOverdue} days`);
    await expect(cells.nth(5)).toContainText(usd(row.balanceDue));
    await expect(tr).not.toContainText("NaN");
  });

  test("a partial payment drops the row's balance by exactly the payment", async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openWorklist(page);
    const f = await arrange(page, request);
    const before = (await apiRow(request, f)) as WorklistRow;
    expect(before, "the row is gone before any payment").not.toBeNull();

    await pay(request, f, PARTIAL);

    const after = await apiRow(request, f);
    expect(after, "a part-paid invoice still owes, so it stays listed").not.toBeNull();
    const expected = roundMoney(f.invoiceTotal - PARTIAL);
    expect((after as WorklistRow).balanceDue).toBe(expected);
    expect(roundMoney(before.balanceDue - (after as WorklistRow).balanceDue)).toBe(PARTIAL);
    expect((after as WorklistRow).daysOverdue).toBe(before.daysOverdue);

    await openWorklist(page);
    const tr = await findRow(page, f);
    await expect(tr.getByRole("cell").nth(5)).toContainText(usd(expected));
  });

  test("Log contact from the row saves a contact the worklist then reports", async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openWorklist(page);
    const f = await arrange(page, request);
    expect(((await apiRow(request, f)) as WorklistRow).lastContact).toBeNull();

    const tr = await findRow(page, f);
    await tr.getByRole("button", { name: `Log contact for ${f.invoiceNumber}` }).click();
    await tr.getByLabel("How").selectOption("SMS");
    await tr.getByRole("button", { name: "Save contact" }).click();
    await expect(page.getByText("Contact saved.")).toBeVisible({ timeout: 15_000 });

    const row = (await apiRow(request, f)) as WorklistRow;
    expect(row.lastContact?.channel).toBe("SMS");
    expect(row.lastContact?.invoiceId).toBe(f.invoiceId);
    // A contact moves no money: the balance is still the part-paid one.
    expect(row.balanceDue).toBe(roundMoney(f.invoiceTotal - paidSoFar));
  });

  test("paying the rest takes the customer off the worklist", async ({ page, request }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openWorklist(page);
    const f = await arrange(page, request);
    const remaining = ((await apiRow(request, f)) as WorklistRow).balanceDue;
    expect(remaining).toBe(roundMoney(f.invoiceTotal - PARTIAL));

    await pay(request, f, remaining);

    expect(paidSoFar).toBe(roundMoney(f.invoiceTotal));
    expect(await apiRow(request, f), "a fully paid invoice must leave the worklist").toBeNull();
    await openWorklist(page);
    await page.getByLabel("Daily batch").selectOption("50");
    await expect(page.getByRole("row").filter({ hasText: CUSTOMER_NAME })).toHaveCount(0);
  });
});
