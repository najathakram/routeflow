/**
 * W-2356 (lead queue item 19): the customer statement shows the right money.
 *
 * Screen: /statements ("Customer statements") -> a row's "View statement" opens the one statement sheet
 * (AccountStatementSheet). The sheet reads GET /customers/:id/account-statement. Its figures are server math:
 * openBalance = sum of each open invoice's unpaid, and unpaid = total - paid - credit. This spec arranges one
 * customer with a known invoice (3 x 4.995, a line that only rounds correctly through @routeflow/pricing) and a partial
 * payment, then proves (1) the API's account-statement JSON is right, and (2) the sheet prints exactly those figures,
 * so a math bug and a display bug are told apart. A second, activity-free customer proves a $0.00 balance is printed,
 * never blank or NaN.
 *
 * Tenant: the approved e2e-routeflow test tenant only (helpers/constants assertTestTenant). Role: operator session.
 * Fixtures: two uniquely named customers created through the API. Cleanup in afterAll: DELETE /customers/:id?force=true
 * (the only delete the API offers once a customer has an invoice and a payment: it soft-deletes the customer and
 * tombstones its login, so no usable login is left behind). The invoice and payment have no delete endpoint once sent
 * and paid; they stay on the removed customer, the same residue 22-payment-truth takes.
 */

import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import { roundMoney } from "@routeflow/pricing";
import { setTenantCookie } from "./helpers/auth";
import { TENANT_SLUG, HAS_E2E_SEED, SEED_SKIP_REASON } from "./helpers/constants";
import { apiBase, operatorAccessToken } from "./helpers/api";

const BASE = process.env.PLAYWRIGHT_BASE_URL ?? "";
const RUN = `${Date.now()}`;
const ACTIVE_NAME = `E2E Stmt Money ${RUN}`;
const IDLE_NAME = `E2E Stmt Idle ${RUN}`;

const QTY = 3;
const UNIT_PRICE = 4.995;
const PAYMENT = 5;

/** Mirrors apps/web/lib/formatting.ts `fmt` (USD, thousands separator, 2 decimals). */
function usd(n: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(n);
}

type Headers = { authorization: string; "x-tenant-slug": string };

interface AccountStatementJson {
  openBalance: number;
  overdue: number;
  openInvoices: Array<{ id: string; total: number; paid: number; unpaid: number }>;
  recentPayments: Array<{ amount: number }>;
}

interface Fixture {
  api: string;
  headers: Headers;
  activeId: string;
  idleId: string;
  invoiceTotal: number;
}

let fixture: Fixture | null = null;
let headersForCleanup: { api: string; headers: Headers; ids: string[] } | null = null;

async function openApp(page: Page): Promise<void> {
  await page.goto("/statements");
  await expect(page.getByLabel("Search customers")).toBeVisible({ timeout: 15_000 });
}

async function mustOk(res: { ok(): boolean; status(): number }, what: string): Promise<void> {
  expect(res.ok(), `${what} returned ${res.status()}`).toBe(true);
}

async function createCustomer(
  request: APIRequestContext,
  api: string,
  headers: Headers,
  businessName: string,
  tag: string,
): Promise<string> {
  const res = await request.post(`${api}/api/v1/customers`, {
    headers,
    data: { username: `e2e_stmt_${tag}_${RUN}`, businessName, contactName: "E2E Tester" },
  });
  await mustOk(res, "POST /customers");
  const customer: { id: string } = (await res.json()).customer;
  expect(customer?.id, "POST /customers carried no customer.id").toBeTruthy();
  headersForCleanup?.ids.push(customer.id);
  return customer.id;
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
  headersForCleanup = { api, headers, ids: [] };

  const activeId = await createCustomer(request, api, headers, ACTIVE_NAME, "a");
  const idleId = await createCustomer(request, api, headers, IDLE_NAME, "i");

  const invoiceRes = await request.post(`${api}/api/v1/invoices`, {
    headers,
    data: {
      customerId: activeId,
      items: [{ description: "E2E statement line", qty: QTY, unitPrice: UNIT_PRICE }],
    },
  });
  await mustOk(invoiceRes, "POST /invoices");
  const invoice: { id: string } = await invoiceRes.json();
  // A DRAFT invoice is not on a statement: issue it through the same route the Send button uses.
  await mustOk(
    await request.post(`${api}/api/v1/invoices/${invoice.id}/send`, { headers }),
    "POST /invoices/:id/send",
  );
  await mustOk(
    await request.post(`${api}/api/v1/invoices/${invoice.id}/payments`, {
      headers,
      data: { amount: PAYMENT, method: "CASH", status: "PAID" },
    }),
    "POST /invoices/:id/payments",
  );

  const invRes = await request.get(`${api}/api/v1/invoices/${invoice.id}`, { headers });
  await mustOk(invRes, "GET /invoices/:id");
  const inv: { subtotal: string | number; taxAmount: string | number; total: string | number } =
    await invRes.json();
  // The line is priced through the shared rounding: 3 x 4.995 = 14.985 -> 14.99 (half up, never 14.98).
  expect(Number(inv.subtotal)).toBe(roundMoney(QTY * UNIT_PRICE));
  expect(Number(inv.total)).toBe(roundMoney(Number(inv.subtotal) + Number(inv.taxAmount)));

  fixture = { api, headers, activeId, idleId, invoiceTotal: Number(inv.total) };
  return fixture;
}

async function readStatement(
  request: APIRequestContext,
  f: Fixture,
  customerId: string,
): Promise<AccountStatementJson> {
  const res = await request.get(`${f.api}/api/v1/customers/${customerId}/account-statement`, {
    headers: f.headers,
  });
  await mustOk(res, "GET /customers/:id/account-statement");
  return res.json();
}

/** Search the list down to one customer and open the sheet from its row. */
async function openSheet(page: Page, businessName: string) {
  await openApp(page);
  await page.getByLabel("Search customers").fill(businessName);
  const row = page.getByRole("row").filter({ hasText: businessName });
  await expect(row).toHaveCount(1, { timeout: 15_000 });
  await row.getByRole("button", { name: "View statement" }).click();
  const sheet = page.getByTestId("account-statement-sheet");
  await expect(sheet).toBeVisible({ timeout: 15_000 });
  return sheet;
}

test.describe("Customer statement money (W-2356)", () => {
  test.skip(!HAS_E2E_SEED, SEED_SKIP_REASON); // tamper-ok: no seed on the nightly; skips with a reason

  test.beforeEach(async ({ context }) => {
    await setTenantCookie(context, BASE);
  });

  test.afterAll(async ({ playwright }) => {
    if (!headersForCleanup) return;
    const ctx = await playwright.request.newContext();
    try {
      for (const id of headersForCleanup.ids) {
        await ctx
          .delete(`${headersForCleanup.api}/api/v1/customers/${id}?force=true`, {
            headers: headersForCleanup.headers,
          })
          .catch(() => undefined);
      }
    } finally {
      await ctx.dispose();
    }
  });

  test("the statement API is right: closing balance = invoice - payment, rounded in cents", async ({
    page,
    request,
  }) => {
    await openApp(page);
    const f = await arrange(page, request);
    const s = await readStatement(request, f, f.activeId);
    const expectedBalance = roundMoney(f.invoiceTotal - PAYMENT);

    expect(s.openInvoices).toHaveLength(1);
    expect(s.openInvoices[0].total).toBe(f.invoiceTotal);
    expect(s.openInvoices[0].paid).toBe(PAYMENT);
    expect(s.openInvoices[0].unpaid).toBe(expectedBalance);
    expect(s.openBalance).toBe(expectedBalance);
    expect(s.recentPayments.map((p) => p.amount)).toEqual([PAYMENT]);
    expect(expectedBalance).toBeGreaterThan(0);
  });

  test("the sheet prints the API's invoice, payment and closing balance at 1440", async ({
    page,
    request,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openApp(page);
    const f = await arrange(page, request);
    const s = await readStatement(request, f, f.activeId);

    const sheet = await openSheet(page, ACTIVE_NAME);
    const row = sheet.getByTestId("account-statement-invoice-row");
    await expect(row).toHaveCount(1);
    // Cells: invoice, due, total, paid, unpaid.
    const cells = row.getByRole("cell");
    await expect(cells.nth(2)).toHaveText(usd(s.openInvoices[0].total));
    await expect(cells.nth(3)).toHaveText(usd(s.openInvoices[0].paid));
    await expect(cells.nth(4)).toContainText(usd(s.openInvoices[0].unpaid));
    await expect(sheet.getByTestId("account-statement-payments")).toContainText(
      usd(s.recentPayments[0].amount),
    );
    await expect(sheet.getByTestId("account-statement-open-balance")).toHaveText(
      usd(s.openBalance),
    );
    await expect(sheet.getByTestId("account-statement-foot-total")).toHaveText(usd(s.openBalance));
    // The list row prints the same balance as the sheet.
    await expect(
      page.getByRole("row").filter({ hasText: ACTIVE_NAME }).getByTestId("statement-balance"),
    ).toContainText(usd(s.openBalance));
  });

  test("a customer with no activity shows $0.00, never blank or NaN", async ({ page, request }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openApp(page);
    const f = await arrange(page, request);
    const s = await readStatement(request, f, f.idleId);
    expect(s.openBalance).toBe(0);
    expect(s.openInvoices).toHaveLength(0);

    const sheet = await openSheet(page, IDLE_NAME);
    await expect(sheet.getByTestId("account-statement-open-balance")).toHaveText(usd(0));
    await expect(sheet.getByTestId("account-statement-none")).toBeVisible();
    await expect(sheet).not.toContainText("NaN");
  });

  test("the same balance reads right at 390 px", async ({ page, request }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openApp(page);
    const f = await arrange(page, request);
    const s = await readStatement(request, f, f.activeId);

    const sheet = await openSheet(page, ACTIVE_NAME);
    await expect(sheet.getByTestId("account-statement-open-balance")).toHaveText(
      usd(s.openBalance),
    );
    await expect(sheet.getByTestId("statement-row-paid")).toHaveText(
      `Paid ${usd(s.openInvoices[0].paid)}`,
    );
    await expect(sheet.getByTestId("account-statement-foot-total")).toHaveText(usd(s.openBalance));
  });
});
