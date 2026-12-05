/**
 * B1660 PR-3b test 12 (R-1594: 7 actions since the reason is asked): a product credit memo on the credit screen.
 *
 * The seven actions: (1) click "New credit memo", (2) type the customer, (3) pick the customer, (4) type the product,
 * (5) pick the product, (6) choose the reason (R-1594: the form starts with none, so a stock move is never silent),
 * (7) click "Give $X credit". The quantity starts at 1, so it is not an action.
 *
 * Needs PR-3a's POST /credit-memos/quote and POST /credit-memos on the target API, so it cannot run before PR-3a is
 * deployed. Tenant: the approved e2e-routeflow seed (helpers/constants.ts asserts it at import). Every fixture is
 * self-provisioned: a throwaway $5.00 product, a customer named "E2E Acme ...", and one DELIVERED order, so the memo has a
 * sale to credit against.
 */
import { test, expect, type Page } from "@playwright/test";
import { setTenantCookie } from "./helpers/auth";
import { TENANT_SLUG } from "./helpers/constants";
import { apiBase, operatorAccessToken } from "./helpers/api";

const BASE = process.env.PLAYWRIGHT_BASE_URL ?? "https://routeflowweb-production.up.railway.app";

async function deliveredOrder(page: Page, suffix: string) {
  const token = await operatorAccessToken(page);
  expect(token, "no operator access token: the operator storageState is stale").toBeTruthy();
  const headers = { authorization: `Bearer ${token}`, "x-tenant-slug": TENANT_SLUG };
  const api = `${apiBase(page.url())}/api/v1`;
  const post = async (path: string, data: unknown) => {
    const res = await page.request.post(`${api}${path}`, { headers, data });
    expect(res.ok(), `POST ${path} returned ${res.status()}`).toBe(true);
    return res.json();
  };
  const product = await post("/products", {
    name: `E2E Memo Widget ${suffix}`,
    unit: "unit",
    pricePerUnit: "5.00",
  });
  const created = await post("/customers", {
    username: `e2e_memo_${suffix}`,
    businessName: `E2E Acme ${suffix}`,
    contactName: "E2E Tester",
  });
  const order = await post("/orders", {
    customerId: created.customer.id,
    status: "PENDING",
    mergeChoice: "separate",
    items: [{ productId: product.id, qty: 2 }],
  });
  for (const status of ["CONFIRMED", "DELIVERED"]) {
    const res = await page.request.patch(`${api}/orders/${order.id}/status`, {
      headers,
      data: { status },
    });
    expect(res.ok(), `PATCH status ${status} returned ${res.status()}`).toBe(true);
  }
  return { productName: `E2E Memo Widget ${suffix}`, businessName: `E2E Acme ${suffix}` };
}

test.describe("Credit memo by product (B1660 PR-3b)", () => {
  test.beforeEach(async ({ context }) => {
    await setTenantCookie(context, BASE);
  });

  test("a product memo takes 7 actions on the credit screen", async ({ page }) => {
    await page.goto("/credit-notes");
    const { productName, businessName } = await deliveredOrder(page, `${Date.now()}`);
    await page.goto("/credit-notes");

    await page.getByRole("button", { name: "New credit memo" }).first().click(); // 1
    await page.getByPlaceholder(/search by business name/i).fill(businessName); // 2
    await page.getByRole("button", { name: new RegExp(businessName) }).click(); // 3
    await page.getByLabel(/add another product/i).fill(productName); // 4
    await page.getByRole("button", { name: productName }).click(); // 5

    await page.getByLabel("Why?").selectOption("EXCESS_ORDER"); // 6

    const give = page.getByRole("button", { name: /^Give \$[\d,]+\.\d{2} credit$/ });
    await expect(give).toBeEnabled({ timeout: 15_000 });
    await give.click(); // 7

    await expect(page.getByText(/credit given\./)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("dialog").getByText(/return|carrying order/i)).toHaveCount(0);
  });
});
