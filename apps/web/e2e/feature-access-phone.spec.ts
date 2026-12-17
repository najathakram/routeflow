/**
 * Feature access on a phone (W-2228): at 390 x 844 a tenant admin opens Settings > Users, taps Feature access on an
 * operator row (the row-action cell is sticky, so it is reachable without a sideways scroll), and the dialog is a
 * full-height sheet whose Save stays in view.
 *
 * Role: tenant admin (tenant-admin.json). Tenant: the approved test tenant via setTenantCookie (assertTestTenant at
 * import time in helpers/constants). READ-ONLY: GET /users/:id/permissions is mocked and nothing is saved.
 */
import { test, expect, type Route } from "@playwright/test";
import { setTenantCookie } from "./helpers/auth";

const BASE = process.env.PLAYWRIGHT_BASE_URL ?? "";

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,PUT,OPTIONS",
  "access-control-allow-headers": "authorization,content-type,x-tenant-slug",
};

const VIEW = {
  groups: ["ORDERS", "DISPATCH", "CUSTOMERS"],
  version: 1,
  mode: "shadow",
  editable: ["DISPATCH", "CUSTOMERS", "CATALOG", "PRICING", "NOTIFICATIONS", "REPORTS", "BAD_DEBT"],
  locked: ["ORDERS"],
  enforcedNow: [{ group: "DISPATCH", actions: ["Dispatch a route"] }],
};

function fulfill(route: Route) {
  if (route.request().method() === "OPTIONS") {
    return route.fulfill({ status: 204, headers: CORS_HEADERS });
  }
  return route.fulfill({
    status: 200,
    contentType: "application/json",
    headers: CORS_HEADERS,
    body: JSON.stringify(VIEW),
  });
}

test.describe("Feature access @ 390 x 844", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("the sheet shows its list and keeps Save in view @smoke", async ({ page, context }) => {
    await setTenantCookie(context, BASE);
    await page.route(/\/api\/v1\/users\/[^/]+\/permissions(\?.*)?$/, fulfill);
    await page.goto("/settings?tab=users");

    const open = page.getByRole("button", { name: /^Feature access for / }).first();
    await open.scrollIntoViewIfNeeded();
    await expect(open).toBeInViewport();
    await open.click();

    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("switch", { name: "Dispatch & delivery" })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Save" })).toBeInViewport();

    // the list scrolls inside the sheet; Save stays put
    await dialog.getByText("Write off bad debts").scrollIntoViewIfNeeded();
    await expect(dialog.getByRole("button", { name: "Save" })).toBeInViewport();
    const box = await dialog.boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(844 - 2);
  });
});
