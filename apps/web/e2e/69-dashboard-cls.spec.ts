/**
 * PKG-8: /dashboard layout shift (CLS < 0.1) with every read delayed 2 s.
 *
 * Visit 1 (undelayed) lets the page record the tenant+user's last-known routes access in
 * localStorage; visit 2 (reload, every dashboard read delayed) is the measured one. Also pins
 * D5: the always-present cards appear, and no empty-state copy shows while data is in flight.
 *
 * Two legs (all read-only, approved test tenants, local stack):
 *  - e2e-routeflow       — routes add-on ON, pre-authenticated operator (the project storageState)
 *  - qa-lite             — NO routes add-on: the Routes/Drivers cards must be absent and nothing shifts
 * The routes legs also assert the Scheduled routes / Active drivers stat cards and the Route Runs /
 * Driver status panels render (a reserved slot must resolve to the real card, never vanish).
 */
import { test, expect, type Page } from "@playwright/test";
import { setTenantCookie, fillWorkspaceIfShown } from "./helpers/auth";
import { TENANT_SLUG, LITE_TENANT_SLUG, HAS_E2E_SEED, SEED_SKIP_REASON } from "./helpers/constants";
import { waitForDataLoaded } from "./helpers/overflow";
import { apiBase, operatorAccessToken } from "./helpers/api";

const BASE = process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3001";
const DELAYED =
  /\/api\/v1\/(orders|invoices|bookkeeping\/finance-dashboard|route-runs|drivers|products|tenants\/me\/(addons|features)|onboarding|settings|ops-dashboard)/;
const EMPTY_COPY =
  /No overdue invoices|No runs scheduled|No drivers found|All stock levels healthy/;
/** The built-in staff order (packages/types dashboard-layout). */
const DEFAULT_ORDER = [
  "stat-cards",
  "pipeline",
  "ar-aging",
  "overdue-invoices",
  "urgent-orders",
  "route-runs",
  "driver-status",
  "low-stock",
  "ops-figures",
  "recent-orders",
] as const;
const ALWAYS = ["Today's revenue", "Overdue invoices", "Active orders", "Low stock items"];

async function installObserver(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __cls: number; __shifts: string[] };
    w.__cls = 0;
    w.__shifts = [];
    const describe = (n: Node | null) =>
      n instanceof Element
        ? `${n.tagName.toLowerCase()}.${String(n.className).split(" ").slice(0, 3).join(".")}[${(n.textContent ?? "").trim().slice(0, 20)}]`
        : "?";
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as unknown as {
        value: number;
        hadRecentInput: boolean;
        sources?: { node: Node | null; previousRect: DOMRect; currentRect: DOMRect }[];
      }[]) {
        if (e.hadRecentInput) continue;
        w.__cls += e.value;
        const src = (e.sources ?? []).map(
          (x) =>
            `${describe(x.node)} y${Math.round(x.previousRect.y)}>${Math.round(x.currentRect.y)} h${Math.round(x.previousRect.height)}>${Math.round(x.currentRect.height)}`,
        );
        w.__shifts.push(`${e.value.toFixed(4)} ${src.join(" | ")}`);
      }
    }).observe({ type: "layout-shift", buffered: true });
  });
}

const LEGS = [
  {
    name: "e2e-routeflow (routes ON)",
    slug: TENANT_SLUG,
    login: false,
    routes: true,
    maxApiCalls: 26,
  },
  {
    name: "qa-lite (no routes)",
    slug: LITE_TENANT_SLUG,
    login: true,
    routes: false,
    maxApiCalls: 22,
  },
] as const;

for (const leg of LEGS) {
  for (const [width, height] of [
    [1440, 900],
    [768, 1024],
    [390, 844],
  ] as const) {
    test.describe(`Dashboard CLS @ ${width} - ${leg.name}`, () => {
      test.skip(!HAS_E2E_SEED, SEED_SKIP_REASON); // tamper-ok: no seed on the nightly; skips with a reason
      if (leg.login) test.use({ storageState: { cookies: [], origins: [] } });
      test.beforeEach(async ({ context }) => {
        await setTenantCookie(context, BASE, leg.slug);
      });

      for (const run of [1, 2]) {
        test(`CLS < 0.1 with delayed reads (run ${run})`, async ({ page }) => {
          await page.setViewportSize({ width, height });
          await installObserver(page);
          if (leg.login) {
            await page.goto("/login");
            await fillWorkspaceIfShown(page, leg.slug);
            await page.getByLabel("Username or email").fill("admin");
            await page.getByPlaceholder("Enter your password").fill("Admin@123");
            await page.getByRole("button", { name: "Sign in", exact: true }).click();
            await page.waitForURL("**/dashboard", { timeout: 30_000 });
          } else {
            await page.goto("/dashboard");
          }
          await waitForDataLoaded(page);

          await page.route(DELAYED, async (route) => {
            await new Promise((r) => setTimeout(r, 2000));
            await route.continue();
          });
          let apiCalls = 0;
          page.on("request", (r) => {
            if (r.url().includes("/api/v1/")) apiCalls++;
          });
          await page.reload();

          // D5: nothing reads as "empty" while loading is still visible.
          for (let i = 0; i < 6; i++) {
            if ((await page.locator(".animate-pulse:visible").count()) === 0) break;
            await expect(page.getByText(EMPTY_COPY)).toHaveCount(0);
            await page.waitForTimeout(250);
          }
          await waitForDataLoaded(page);
          await page.waitForTimeout(1000);

          const { cls, shifts } = await page.evaluate(() => {
            const w = window as unknown as { __cls: number; __shifts: string[] };
            return { cls: w.__cls, shifts: w.__shifts };
          });
          // eslint-disable-next-line no-console
          console.log(
            `CLS ${leg.slug} ${width} run${run} = ${cls.toFixed(4)} (api calls ${apiCalls})\n  ${shifts.join("\n  ")}`,
          );
          expect(cls).toBeLessThan(0.1);
          // W-1980 PR B adds the Operations reads (4, or 3 without routes) to the previous ceiling (22 / 19).
          expect(apiCalls).toBeLessThanOrEqual(leg.maxApiCalls);
          // The Operations row holds its reserved height, so it is on screen at every width without a jump.
          await expect(page.getByTestId("dashboard-ops")).toBeVisible();
          const stats = page.getByTestId("dashboard-stats");
          for (const label of ALWAYS) await expect(stats.getByText(label)).toBeVisible();
          for (const label of ["Scheduled routes", "Active drivers"]) {
            if (leg.routes) await expect(stats.getByText(label)).toBeVisible();
            else await expect(stats.getByText(label)).toHaveCount(0);
          }
          for (const panel of ["Scheduled route runs", "Driver status"]) {
            if (leg.routes) await expect(page.getByText(panel).first()).toBeVisible();
            else await expect(page.getByText(panel)).toHaveCount(0);
          }
        });
      }
    });
  }
}

/**
 * W-1497 PR-C (A15), the cold-cache leg: a saved non-default layout (two widgets hidden), the browser's cached copy
 * cleared, every dashboard read delayed. The area must hold reserved slots until the layout answers, so nothing that is
 * hidden is drawn or fetched and nothing reorders. Same CLS threshold and the same call ceiling as the e2e-routeflow leg
 * above (no new limit). Reads and writes only the e2e-routeflow operator's own layout, and resets it at the end.
 */
/** Recent orders was saved first: it sits above the key figures once the layout is known, and stays there. */
async function expectSavedOrder(page: Page) {
  const recent = await page.getByText("Recent orders", { exact: true }).first().boundingBox();
  const stats = await page.getByTestId("dashboard-stats").boundingBox();
  expect(recent && stats && recent.y < stats.y).toBe(true);
}

test.describe("Dashboard CLS, saved layout and no cached copy", () => {
  test.skip(!HAS_E2E_SEED, SEED_SKIP_REASON); // tamper-ok: no seed on the nightly; skips with a reason
  test.beforeEach(async ({ context }) => {
    await setTenantCookie(context, BASE, TENANT_SLUG);
  });

  test("CLS < 0.1, hidden widgets never drawn", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await installObserver(page);
    await page.goto("/dashboard");
    await waitForDataLoaded(page);
    const token = await operatorAccessToken(page);
    test.skip(!token, "no operator token in this session");
    const api = `${apiBase(BASE)}/api/v1/layouts/dashboard`;
    const headers = { Authorization: `Bearer ${token}` };
    const read = async () => (await (await page.request.get(api, { headers })).json()).user;
    const save = async (doc: object | null) =>
      page.request.put(`${api}/me`, {
        headers,
        data: { doc, expectedVersion: (await read())?.version ?? 0 },
      });
    try {
      // Reordered AND two hidden: Recent orders moves from the bottom to the top.
      const SAVED = [
        "recent-orders",
        ...DEFAULT_ORDER.filter(
          (w) => !["recent-orders", "low-stock", "driver-status"].includes(w),
        ),
      ];
      expect((await save({ widgets: SAVED, hidden: ["low-stock", "driver-status"] })).ok()).toBe(
        true,
      );
      await page.evaluate(() => {
        for (const k of Object.keys(localStorage))
          if (k.startsWith("rf-dash-layout:")) localStorage.removeItem(k);
      });
      await page.route(DELAYED, async (route) => {
        await new Promise((r) => setTimeout(r, 2000));
        await route.continue();
      });
      // The layout answer is slow too, so the default-to-saved order swap paints and is measured.
      await page.route("**/api/v1/layouts/dashboard", async (route) => {
        await new Promise((r) => setTimeout(r, 1000));
        await route.continue();
      });
      let apiCalls = 0;
      page.on("request", (r) => {
        if (r.url().includes("/api/v1/")) apiCalls++;
      });
      const answered = page.waitForResponse((r) => r.url().includes("/api/v1/layouts/dashboard"));
      await page.reload();
      await answered;
      // The layout is known and every widget read is still delayed: the slots already stand in the saved order.
      await page.waitForTimeout(300);
      await expectSavedOrder(page);
      await waitForDataLoaded(page);
      await page.waitForTimeout(1000);
      await expectSavedOrder(page);
      const cls = await page.evaluate(() => (window as unknown as { __cls: number }).__cls);
      expect(cls).toBeLessThan(0.1);
      expect(apiCalls).toBeLessThanOrEqual(22);
      await expect(page.getByText("Low stock", { exact: true })).toHaveCount(0);
      await expect(page.getByText("Driver status")).toHaveCount(0);
    } finally {
      await save(null);
    }
  });
});
