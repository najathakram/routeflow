/**
 * W-1497 PR-C: personal dashboard edit mode (approved test tenant e2e-routeflow, pre-authenticated operator, local stack).
 * Hide a widget, Done, reload: it stays hidden; Reset brings it back. Leaves the tenant's operator layout as it found it.
 */
import { test, expect } from "@playwright/test";
import { setTenantCookie } from "./helpers/auth";
import { TENANT_SLUG } from "./helpers/constants";
import { waitForDataLoaded } from "./helpers/overflow";

const BASE = process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3001";

test.describe("Dashboard edit mode", () => {
  test.beforeEach(async ({ context }) => {
    await setTenantCookie(context, BASE, TENANT_SLUG);
  });

  test("hide Low stock, Done, reload keeps it hidden; Reset brings it back", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/dashboard");
    await waitForDataLoaded(page);
    await page.getByRole("button", { name: "Edit dashboard" }).click();
    await page.getByRole("button", { name: "Hide Low stock" }).click();
    await page.getByRole("button", { name: "Done" }).click();
    await expect(page.getByRole("toolbar", { name: "Edit dashboard" })).toHaveCount(0);
    await page.reload();
    await waitForDataLoaded(page);
    await expect(page.getByRole("heading", { name: "Low stock" })).toHaveCount(0);

    await page.getByRole("button", { name: "Edit dashboard" }).click();
    await page.getByRole("button", { name: "Reset" }).click();
    await page.getByRole("button", { name: "Done" }).click();
    await page.reload();
    await waitForDataLoaded(page);
    await expect(page.getByText("Low stock").first()).toBeVisible();
  });
});
