/**
 * W-1504 T37 (R16), the e2e leg: a void shows up in the record's History panel, by its label, with its reason.
 *
 * The brief's case voids an INVOICE, but on master an invoice void writes no History row yet: the `invoice.voided`
 * writer arrives with W-1504 PR-2. A credit-note void already writes one (SA-442 `VOIDED`, read through the legacy
 * adapter as "Credit note voided"), so this spec drives the same panel through that path today. When PR-2 lands, an
 * invoice case joins this file.
 *
 * Writes on the approved e2e seed tenant only (helpers/constants.ts asserts it at import): one throwaway customer and
 * one 1.00 standalone credit note, voided by the test itself. Residue: an unused customer and a VOID note, the same
 * tolerance specs 21/22/24/27/30 take. Role: TENANT_ADMIN (always reads History).
 *
 * Never run `npx playwright test` for this file locally on a shared lane; the after-deploy pipeline runs it.
 */
import { test, expect, type Page } from "@playwright/test";
import { setTenantCookie } from "./helpers/auth";
import { TENANT_SLUG } from "./helpers/constants";
import { apiBase, operatorAccessToken } from "./helpers/api";

const BASE = process.env.PLAYWRIGHT_BASE_URL ?? "https://routeflowweb-production.up.railway.app";

async function apiHeaders(page: Page) {
  const token = await operatorAccessToken(page);
  return token ? { authorization: `Bearer ${token}`, "x-tenant-slug": TENANT_SLUG } : null;
}

test.describe("History panel (W-1504 T37)", () => {
  test.beforeEach(async ({ context }) => {
    await setTenantCookie(context, BASE);
  });

  test("a voided credit note's History shows 'Credit note voided' and its reason, never the action code", async ({
    page,
    request,
  }) => {
    await page.goto("/orders");
    await expect(page.getByRole("button", { name: "New Order" })).toBeVisible({ timeout: 15_000 });

    const headers = await apiHeaders(page);
    expect(headers, "no access token in localStorage: the storageState is stale").toBeTruthy();
    const api = apiBase(page.url());
    const suffix = Date.now();

    const customerRes = await request.post(`${api}/api/v1/customers`, {
      headers: headers!,
      data: {
        username: `e2e_t37_${suffix}`,
        businessName: `E2E T37 History Co ${suffix}`,
        contactName: "E2E Tester",
      },
    });
    expect(customerRes.ok(), `POST /customers returned ${customerRes.status()}`).toBe(true);
    const customerId: string = (await customerRes.json()).customer?.id;
    expect(customerId, "POST /customers carried no customer.id").toBeTruthy();

    const cnRes = await request.post(`${api}/api/v1/credit-notes`, {
      headers: headers!,
      data: { customerId, amount: 1, reason: "E2E T37 fixture" },
    });
    expect(cnRes.ok(), `POST /credit-notes returned ${cnRes.status()}`).toBe(true);
    const creditNoteId: string = (await cnRes.json()).id;
    expect(creditNoteId, "POST /credit-notes carried no id").toBeTruthy();

    const reason = `E2E T37 void ${suffix}`;
    const voidRes = await request.post(
      `${api}/api/v1/credit-notes/${creditNoteId}/void-with-reversal`,
      { headers: headers!, data: { reason } },
    );
    expect(voidRes.ok(), `POST void-with-reversal returned ${voidRes.status()}`).toBe(true);

    await page.goto(`/credit-notes/${creditNoteId}`);
    const history = page.getByTestId("audit-history");
    await expect(history).toBeVisible({ timeout: 15_000 });
    await expect(history.getByText("Credit note voided")).toBeVisible({ timeout: 15_000 });
    await expect(history.getByText(reason)).toBeVisible();
    await expect(history.getByText("VOIDED", { exact: true })).toHaveCount(0);
  });
});
