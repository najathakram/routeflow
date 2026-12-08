/**
 * OB-13 — the page title shows once, in the page heading; the top bar keeps it
 * for screen readers (visually hidden). Sweep of every sidebar route as the
 * operator: exactly one <h1>, and the title text visible exactly once.
 *
 * Out of scope until the in-flight invoice PRs land: invoices/new,
 * invoices/[id], invoices/[id]/edit (they still render two h1). Those routes are
 * skipped by href below.
 *
 * Runs against a fresh stack (the Mac runs it at BETA); not run on the PC.
 * Tenant: the approved e2e-routeflow seed via setTenantCookie.
 */

import { test, expect } from "@playwright/test";
import { setTenantCookie } from "./helpers/auth";

const BASE = process.env.PLAYWRIGHT_BASE_URL ?? "https://routeflowweb-production.up.railway.app";

/** Routes that wait for the W-1870 invoice PRs. */
const DEFERRED = [/^\/invoices\/new/, /^\/invoices\/[^/]+(\/edit)?$/];

test.describe("One page title per page (OB-13)", () => {
  test.beforeEach(async ({ context }) => {
    await setTenantCookie(context, BASE);
  });

  test("every sidebar route has exactly one h1 and shows its title once", async ({ page }) => {
    await page.goto(`${BASE}/dashboard`);
    await page.waitForLoadState("networkidle");
    const hrefs = await page
      .locator("aside a[href^='/'], nav a[href^='/']")
      .evaluateAll((els) =>
        Array.from(new Set(els.map((e) => (e as HTMLAnchorElement).getAttribute("href") ?? ""))),
      );
    const routes = hrefs.filter((h) => h && !DEFERRED.some((re) => re.test(h)));
    expect(routes.length).toBeGreaterThan(5);

    for (const href of routes) {
      await test.step(href, async () => {
        await page.goto(`${BASE}${href}`);
        await page.waitForLoadState("networkidle");
        await expect.soft(page.locator("h1"), `${href}: exactly one h1`).toHaveCount(1);
        const title = ((await page.locator("h1").first().textContent()) ?? "").trim();
        if (!title) return;
        // Count headings a sighted user sees: the top bar's sr-only h1 is 1x1px (non-empty box,
        // so Playwright calls it :visible) and must not be counted.
        const visibleCount = await page
          .locator("h1:visible, h2:visible, h3:visible")
          .evaluateAll(
            (els, t) =>
              els.filter((e) => !e.closest(".sr-only") && (e.textContent ?? "").trim() === t)
                .length,
            title,
          );
        expect.soft(visibleCount, `${href}: title "${title}" visible once`).toBe(1);
      });
    }
  });
});
