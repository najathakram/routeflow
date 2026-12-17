/**
 * W-1497 PR-C: personal dashboard edit mode (approved test tenant e2e-routeflow, pre-authenticated operator, local stack).
 * Hide a widget, Done, reload: it stays hidden; Reset brings it back. Leaves the tenant's operator layout as it found it.
 */
import path from "path";
import { test, expect } from "@playwright/test";
import { e2eAuthDir } from "../lib/e2e-auth-dir";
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

  // Both start from a 409. "Use the other one" ends edit mode at once. A Keep mine whose save succeeds does too: the
  // stub answers the second PUT with the doc it was sent (page cache only; nothing is stored).
  for (const choice of ["Use the other one", "Keep mine"]) {
    test(`after '${choice}', an immediate Edit keeps focus on Add widget (no late restore to Done)`, async ({
      page,
    }) => {
      let puts = 0;
      await page.route("**/layouts/dashboard/me", (route) => {
        if (route.request().method() !== "PUT") return route.fallback();
        if (puts++ === 0) return route.fulfill(conflict);
        const sent = route.request().postDataJSON() as { doc: unknown };
        return route.fulfill({
          json: {
            scopeId: "stub",
            doc: sent.doc,
            version: 99,
            updatedAt: new Date().toISOString(),
            changedBySupportAt: null,
          },
        });
      });
      await hideAndSave(page);
      await page.getByRole("button", { name: choice }).click();
      await expect(page.getByRole("toolbar", { name: "Edit dashboard" })).toHaveCount(0);
      // At once, without waiting for the prompt's exit animation: a late restore would land after this.
      await page.getByRole("button", { name: "Edit dashboard" }).dispatchEvent("click");
      await expect(page.getByRole("toolbar", { name: "Edit dashboard" })).toBeVisible();
      let waited = 0;
      for (const ms of [50, 300, 1000, 2000]) {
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

  // W-1497 PR-D, real Chromium. "Edit for" draws for a business admin only, so this block signs in as the e2e tenant admin
  // (the state the setup project writes). A native select with aria-disabled still opens and changes, so only timed reads
  // after a real change event show the choice never switches and focus stays on the select. Reads and saves are stubbed;
  // nothing presses Done, so no layout is stored.
  test.describe("Edit for (tenant admin)", () => {
    test.use({ storageState: path.join(e2eAuthDir(), "tenant-admin.json") });

    test("while the draft is dirty, choosing Operators never switches the target, and focus stays", async ({
      page,
    }) => {
      let roleReads = 0;
      await page.route("**/layouts/dashboard/roles/**", (route) => {
        roleReads += 1;
        return route.fulfill({
          json: { roleScopeId: "builtin:OPERATOR", role: null, personalCount: 0 },
        });
      });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto("/dashboard");
      await waitForDataLoaded(page);
      await page.getByRole("button", { name: "Edit dashboard" }).click();
      const select = page.getByRole("combobox", { name: "Edit for" });
      await page.getByRole("button", { name: "Hide Low stock" }).click();
      await select.focus();
      await expect(select).toHaveAttribute("aria-disabled", "true");
      // Playwright treats an aria-disabled select's options as not enabled (force does not help), so send the change a
      // real select would send; on a clean draft the same event does switch the target
      await select.evaluate((el: HTMLSelectElement) => {
        el.value = "builtin:OPERATOR";
        el.dispatchEvent(new Event("change", { bubbles: true }));
      });
      let waited = 0;
      for (const ms of [50, 300, 1000]) {
        await page.waitForTimeout(ms - waited);
        waited = ms;
        const now = await page.evaluate(() => {
          const el = document.getElementById("edit-for") as HTMLSelectElement | null;
          return { value: el?.value, focused: document.activeElement === el };
        });
        expect(now, `select at ${ms} ms`).toEqual({ value: "me", focused: true });
      }
      const reason = await select.getAttribute("aria-describedby");
      await expect(page.locator(`#${reason}`)).toContainText("Done or Cancel");
      expect(roleReads).toBe(0);
    });
  });
});
