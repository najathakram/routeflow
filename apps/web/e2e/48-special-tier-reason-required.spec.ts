/**
 * W-2854 — a price reason is never required. On the order editor a SPECIAL-tier line's price moves
 * (here to exactly the list price) and saves with no reason; the box never shows by itself, only a
 * quiet "Add a reason" link. 1440 / 768 / 390. The second test keeps B465's substitute + Undo case.
 *
 * Role: OPERATOR (pre-authenticated storageState). Tenant: the approved e2e-routeflow seed. Every
 * fixture is self-provisioned through the API and addressed by the ids it hands back.
 */

import { test, expect, type Page } from "@playwright/test";
import { setTenantCookie } from "./helpers/auth";
import { TENANT_SLUG } from "./helpers/constants";
import { apiBase, operatorAccessToken } from "./helpers/api";

const BASE = process.env.PLAYWRIGHT_BASE_URL ?? "https://routeflowweb-production.up.railway.app";

const VIEWPORTS = [
  { name: "1440", width: 1440, height: 900 },
  { name: "768", width: 768, height: 1024 },
  { name: "390", width: 390, height: 844 },
] as const;

async function apiHeaders(
  page: Page,
): Promise<{ authorization: string; "x-tenant-slug": string } | null> {
  const token = await operatorAccessToken(page);
  if (!token) return null;
  return { authorization: `Bearer ${token}`, "x-tenant-slug": TENANT_SLUG };
}

test.describe("Order-edit SPECIAL-tier price needs no reason (W-2854)", () => {
  test.beforeEach(async ({ context }) => {
    await setTenantCookie(context, BASE);
  });

  test("W-2854: a SPECIAL-tier line repriced to exactly list saves with no reason, at 1440/768/390", async ({
    page,
    request,
  }) => {
    await page.goto("/orders");
    await expect(page.getByRole("button", { name: "New Order" })).toBeVisible({
      timeout: 15_000,
    });

    const headers = await apiHeaders(page);
    expect(
      headers,
      "no operator access token in localStorage — operator storageState is stale or the setup project did not run",
    ).toBeTruthy();
    const api = apiBase(page.url());
    const suffix = Date.now();

    // ── Fixture: a tiered product — priceTier3 distinct from list, so the
    // SPECIAL price ($8) and list ($20) are never confusable.
    const listPrice = 20.0;
    const tier3Price = 8.0;
    const productRes = await request.post(`${api}/api/v1/products`, {
      headers: headers!,
      data: {
        name: `E2E B465 Special ${suffix}`,
        unit: "unit",
        pricePerUnit: listPrice.toFixed(2),
        priceTier3: tier3Price.toFixed(2),
      },
    });
    expect(productRes.ok(), `POST /products returned ${productRes.status()}`).toBe(true);
    const product: { id: string; name: string } = await productRes.json();

    // ── Fixture: a fresh tier-3 (SPECIAL) customer + DRAFT order per viewport.
    // #815 proof-run finding: this loop's flow legitimately PERSISTS a
    // documented $20 override on its second (with-reason) save each
    // iteration. Reusing ONE order across all three viewports meant viewport
    // 2+ reloaded an order ALREADY repriced to $20 by viewport 1's own
    // successful save — failing the tier-price sanity check below with no
    // fix-related cause at all. Reusing ONE customer instead (fresh order,
    // same customer) still 409s: a second open DRAFT for the same customer
    // hits create()'s own-customer auto-merge/consolidation path. A fresh
    // customer per viewport sidesteps both — only the product (never
    // mutated) is safe to share across iterations.
    for (const vp of VIEWPORTS) {
      const customerRes = await request.post(`${api}/api/v1/customers`, {
        headers: headers!,
        data: {
          username: `e2e_b465_${suffix}_${vp.name}`,
          businessName: `E2E B465 Special-Tier Reason ${suffix} ${vp.name}`,
          contactName: "E2E Tester",
          pricingTier: 3,
        },
      });
      expect(customerRes.ok(), `POST /customers returned ${customerRes.status()}`).toBe(true);
      const customer: { id: string } = (await customerRes.json()).customer;
      expect(customer?.id, "POST /customers response carried no customer.id").toBeTruthy();

      const orderRes = await request.post(`${api}/api/v1/orders`, {
        headers: headers!,
        data: {
          customerId: customer.id,
          status: "DRAFT",
          items: [{ productId: product.id, qty: 1 }],
        },
      });
      expect(orderRes.ok(), `POST /orders returned ${orderRes.status()}`).toBe(true);
      const order: { id: string } = await orderRes.json();
      expect(order?.id, "POST /orders response carried no id").toBeTruthy();

      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.goto(`/orders/${order.id}`);

      const productName = page.getByText(product.name, { exact: true });
      await expect(productName).toBeVisible({ timeout: 15_000 });
      const lineRow = productName.locator(
        'xpath=ancestor::div[.//*[(starts-with(normalize-space(text()),"Price per ") or normalize-space(text())="Price each")]][1]',
      );
      const unitPriceInput = lineRow.getByText(/^Price (per .+|each)$/).locator("xpath=..//input");
      // Sanity: the line really did resolve to the tier price, not list.
      await expect(unitPriceInput).toHaveValue(tier3Price.toFixed(2), { timeout: 10_000 });

      await unitPriceInput.fill(listPrice.toFixed(2));
      await unitPriceInput.blur();

      await expect(lineRow.getByRole("button", { name: /^Add a reason/ })).toBeVisible();
      await expect(lineRow.getByRole("textbox", { name: /^Reason/ })).toHaveCount(0);
      await page.screenshot({
        path: `local-assets/e2e/w2854-add-a-reason-${vp.name}.png`,
        fullPage: false,
      });

      const [saved] = await Promise.all([
        page.waitForResponse(
          (r) => r.url().includes(`/orders/${order.id}/items`) && r.request().method() === "PATCH",
        ),
        page.getByRole("button", { name: "Save draft", exact: true }).click(),
      ]);
      expect(saved.ok(), `PATCH /orders/${order.id}/items returned ${saved.status()}`).toBe(true);
    }
  });

  test("REG-B465-WEB-SUB: substituting into a SPECIAL-tier product needs no reason to save; Undo-ing the substitution sends no UPDATE for that line at all (B465 fix round 5)", async ({
    page,
    request,
  }) => {
    // Round-4 briefly reset originalUnitPrice (Undo's own restore point) to
    // the substitute's price at substitution time — Undo then "restored" the
    // substitute's own price instead of the pre-substitution one, silently
    // repricing the line on save. Round 5 uses a separate reasonBaselinePrice
    // for the reason-required check and leaves originalUnitPrice untouched.
    await page.goto("/orders");
    await expect(page.getByRole("button", { name: "New Order" })).toBeVisible({
      timeout: 15_000,
    });

    const headers = await apiHeaders(page);
    expect(
      headers,
      "no operator access token in localStorage — operator storageState is stale or the setup project did not run",
    ).toBeTruthy();
    const api = apiBase(page.url());
    const suffix = Date.now();

    // ── Fixture: an ordinary (non-special) starting product for the line —
    // substitution replaces this with the SPECIAL product below.
    const plainProductRes = await request.post(`${api}/api/v1/products`, {
      headers: headers!,
      data: { name: `E2E B465 Sub Plain ${suffix}`, unit: "unit", pricePerUnit: "5.00" },
    });
    expect(
      plainProductRes.ok(),
      `POST /products (plain) returned ${plainProductRes.status()}`,
    ).toBe(true);
    const plainProduct: { id: string; name: string } = await plainProductRes.json();

    // ── Fixture: the SPECIAL-tier substitute target.
    const specialListPrice = 20.0;
    const specialTier3Price = 8.0;
    const specialProductRes = await request.post(`${api}/api/v1/products`, {
      headers: headers!,
      data: {
        name: `E2E B465 Sub Special ${suffix}`,
        unit: "unit",
        pricePerUnit: specialListPrice.toFixed(2),
        priceTier3: specialTier3Price.toFixed(2),
      },
    });
    expect(
      specialProductRes.ok(),
      `POST /products (special) returned ${specialProductRes.status()}`,
    ).toBe(true);
    const specialProduct: { id: string; name: string } = await specialProductRes.json();

    const customerRes = await request.post(`${api}/api/v1/customers`, {
      headers: headers!,
      data: {
        username: `e2e_b465_sub_${suffix}`,
        businessName: `E2E B465 Substitute Baseline ${suffix}`,
        contactName: "E2E Tester",
        pricingTier: 3,
      },
    });
    expect(customerRes.ok(), `POST /customers returned ${customerRes.status()}`).toBe(true);
    const customer: { id: string } = (await customerRes.json()).customer;
    expect(customer?.id, "POST /customers response carried no customer.id").toBeTruthy();

    const orderRes = await request.post(`${api}/api/v1/orders`, {
      headers: headers!,
      data: {
        customerId: customer.id,
        status: "DRAFT",
        items: [{ productId: plainProduct.id, qty: 1 }],
      },
    });
    expect(orderRes.ok(), `POST /orders returned ${orderRes.status()}`).toBe(true);
    const order: { id: string } = await orderRes.json();
    expect(order?.id, "POST /orders response carried no id").toBeTruthy();

    await page.goto(`/orders/${order.id}`);
    const lineRow = page
      .getByText(plainProduct.name, { exact: true })
      .locator(
        'xpath=ancestor::div[.//*[(starts-with(normalize-space(text()),"Price per ") or normalize-space(text())="Price each")]][1]',
      );
    await expect(lineRow).toBeVisible({ timeout: 15_000 });

    await lineRow.getByRole("button", { name: "Substitute", exact: true }).click();
    // SubstitutePicker fetches by search term (no default full listing) — type
    // the product's own name before selecting it, same as the add-input flow.
    await page.getByPlaceholder("Search products…").fill(specialProduct.name);
    await page.getByRole("button", { name: specialProduct.name }).click();

    // ── Substituted line now resolves to the SPECIAL tier price with no
    // reason typed — save must succeed with NO required-reason refusal at
    // all (the substitution itself is never a repricing decision). Wait for
    // the actual PATCH response and assert 2xx — a vacuous
    // `not.toBeVisible` on the error toast would pass just as well if the
    // click silently did nothing, proving nothing about a real save.
    const [saveResponse] = await Promise.all([
      page.waitForResponse(
        (r) => r.url().includes(`/orders/${order.id}/items`) && r.request().method() === "PATCH",
      ),
      page.getByRole("button", { name: "Save draft", exact: true }).click(),
    ]);
    expect(
      saveResponse.status(),
      `PATCH /orders/${order.id}/items returned ${saveResponse.status()}`,
    ).toBeGreaterThanOrEqual(200);
    expect(saveResponse.status()).toBeLessThan(300);

    // Reopen for a fresh edit session and prove Undo-ing a substitution sends
    // NO PATCH at all: a perfect Undo restores every field to its pre-
    // substitution value, so buildItemUpdates() finds nothing changed and
    // handleSaveItems short-circuits before ever calling the mutation.
    await page.goto(`/orders/${order.id}`);
    const specialLineRow = page
      .getByText(specialProduct.name, { exact: true })
      .locator(
        'xpath=ancestor::div[.//*[(starts-with(normalize-space(text()),"Price per ") or normalize-space(text())="Price each")]][1]',
      );
    await expect(specialLineRow).toBeVisible({ timeout: 15_000 });
    await specialLineRow.getByRole("button", { name: "Substitute", exact: true }).click();
    await page.getByPlaceholder("Search products…").fill(plainProduct.name);
    await page.getByRole("button", { name: plainProduct.name }).click();
    await specialLineRow.getByRole("button", { name: "Undo", exact: true }).click();

    let itemsPatchFired = false;
    page.on("request", (r) => {
      if (r.method() === "PATCH" && r.url().includes(`/orders/${order.id}/items`)) {
        itemsPatchFired = true;
      }
    });
    await page.getByRole("button", { name: "Save draft", exact: true }).click();
    // Give any (unwanted) request a moment to fire before asserting its absence.
    await page.waitForTimeout(1_500);
    expect(itemsPatchFired).toBe(false);
  });
});
