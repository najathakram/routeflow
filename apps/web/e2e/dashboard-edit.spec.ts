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

  // Real-browser focus after the 409 prompt closes. Radix returns focus after the dialog's exit animation, so a late
  // restore can land after the person has moved on; jest has no animation and cannot show it. Saves are stubbed so the
  // tenant's layout is never changed.
  const conflict = {
    status: 409,
    contentType: "application/json",
    body: JSON.stringify({ code: "LAYOUT_VERSION_CONFLICT" }),
  };
  const active = (page: import("@playwright/test").Page) =>
    page.evaluate(() => {
      const a = document.activeElement;
      return !a || a === document.body ? "BODY" : (a.textContent || a.id || a.tagName).trim();
    });
  const hideAndSave = async (page: import("@playwright/test").Page) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/dashboard");
    await waitForDataLoaded(page);
    await page.getByRole("button", { name: "Edit dashboard" }).click();
    await page.getByRole("button", { name: "Hide Low stock" }).click();
    await page.getByRole("button", { name: "Done" }).click();
  };

  for (const choice of ["Use the other one", "Keep mine"]) {
    test(`after '${choice}', the next Edit keeps focus on Add widget (no late restore to Done)`, async ({
      page,
    }) => {
      let puts = 0;
      await page.route("**/layouts/dashboard/me", (route) =>
        route.request().method() === "PUT" && puts++ === 0
          ? route.fulfill(conflict)
          : route.fulfill({ status: 500, contentType: "application/json", body: "{}" }),
      );
      await hideAndSave(page);
      await page.getByRole("button", { name: choice }).click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(page.getByRole("toolbar", { name: "Edit dashboard" })).toHaveCount(0);
      await page.getByRole("button", { name: "Edit dashboard" }).click();
      let waited = 0;
      for (const ms of [50, 250, 750, 1500]) {
        await page.waitForTimeout(ms - waited);
        waited = ms;
        expect(await active(page), `focus at ${ms} ms`).toBe("Add widget");
      }
    });
  }

  test("a slow Keep mine never drops focus to body, and Done gets it when the save ends", async ({
    page,
  }) => {
    let puts = 0;
    await page.route("**/layouts/dashboard/me", async (route) => {
      if (puts++ === 0) return route.fulfill(conflict);
      await new Promise((r) => setTimeout(r, 1500));
      return route.fulfill({ status: 500, contentType: "application/json", body: "{}" });
    });
    await hideAndSave(page);
    await page.getByRole("button", { name: "Keep mine" }).click();
    let waited = 0;
    for (const ms of [100, 500, 1000]) {
      await page.waitForTimeout(ms - waited);
      waited = ms;
      expect(await active(page), `focus at ${ms} ms`).not.toBe("BODY");
    }
    await expect(page.getByRole("button", { name: "Done" })).toBeFocused({ timeout: 5000 });
  });
});
