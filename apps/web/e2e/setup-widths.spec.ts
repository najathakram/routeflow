/**
 * W-1954 A2b: the Setup tab's Features rows hold their shape at 1280, 1366, 1440 and 1920 (a feature name is one
 * line) and at 390 (an exception's end date is not cut, nothing scrolls sideways). With SETUP_PROOF_DIR set it also
 * writes the captures at 1440, 1024 and 390.
 *
 * Every API read is answered in the browser (the same pattern as bo-web-readiness.spec.ts): the tenant is the
 * throwaway `qa-setup-widths-1`, the fake super-admin token is only decoded client-side, no write is ever answered
 * with success, and no real business is contacted. `PLAYWRIGHT_BASE_URL` has no default.
 */
import { test, expect, type Page, type Route } from "@playwright/test";
import path from "path";
import { mockOverviewReads, mockUnmockedBackoffice } from "./helpers/bo-api-mocks";

function baseUrl(): string {
  const value = process.env.PLAYWRIGHT_BASE_URL;
  if (value === undefined || value.trim() === "") {
    throw new Error(
      "PLAYWRIGHT_BASE_URL is not set. Point it at the local stack (http://localhost:3001); there is no default.",
    );
  }
  return value;
}

test.use({ baseURL: baseUrl() });

const TENANT_ID = "qa-setup-widths-1";
const PROOF_DIR = process.env.SETUP_PROOF_DIR;

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const token = () =>
  `${b64({ alg: "none", typ: "JWT" })}.${b64({
    sub: "qa-fake-admin",
    role: "SUPER_ADMIN",
    exp: Math.floor(Date.now() / 1000) + 3600,
  })}.fake-signature`;

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,PUT,PATCH,OPTIONS",
  "access-control-allow-headers": "authorization,content-type,x-tenant-slug",
};
const json = (route: Route, body: unknown, status = 200) =>
  route.request().method() === "OPTIONS"
    ? route.fulfill({ status: 204, headers: CORS })
    : route.fulfill({
        status,
        contentType: "application/json",
        headers: CORS,
        body: JSON.stringify(body),
      });

const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString();

const NAMES: Array<[string, string, string]> = [
  ["counter_sales", "Counter sales and walk-in tills", "what_it_sells"],
  ["estimates", "Estimates and quotes", "what_it_sells"],
  ["buyer_portal", "Buyer portal", "what_it_sells"],
  ["routes", "Routes and drivers", "hand_over"],
  ["recurring_invoices", "Repeat invoices", "how_it_gets_paid"],
  ["commissions", "Sales agent commissions and payouts", "how_it_gets_paid"],
];

const REGISTRY = NAMES.map(([key, label, category]) => ({
  key,
  kind: "boolean",
  area: "selling",
  label,
  description: `${label} description`,
  lifecycle: "ga",
  internal: false,
  purpose: "business",
  category,
  keywords: [],
  ifOff: `Without ${label} the business loses it.`,
  gate: { via: "none", state: "none" },
  billing: { skus: [] },
  grant: { override: true, plan: true, mode: false },
}));

const base = (key: string) => ({
  key,
  area: "selling",
  serving: true,
  served: true,
  resolver: true,
  source: "PRESET",
  state: "on",
  why: "plan",
  actions: ["DENY"],
  detail: { planKey: "GROWTH", catalogVersionId: "c1", enforced: true },
  billing: { charged: false },
  keywords: [],
  includedIn: [],
  planGives: { planKey: "GROWTH", planName: "Growth", on: true },
});

const EFFECTIVE = [
  base("counter_sales"),
  base("estimates"),
  {
    ...base("buyer_portal"),
    source: "OVERRIDE_GRANT",
    why: "override",
    actions: ["DENY", "CLEAR"],
    planGives: { planKey: "GROWTH", planName: "Growth", on: false },
    detail: {
      planKey: "GROWTH",
      catalogVersionId: "c1",
      enforced: true,
      expiresAt: day(20),
      reason: "Free trial before moving to Growth",
    },
  },
  base("routes"),
  {
    ...base("recurring_invoices"),
    serving: false,
    served: false,
    resolver: false,
    state: "off",
    why: "none",
    actions: ["GRANT"],
    planGives: { planKey: "GROWTH", planName: "Growth", on: false },
    includedIn: [{ kind: "plan", key: "SCALE", name: "Scale", monthlyPrice: "599.00" }],
  },
  {
    ...base("commissions"),
    serving: false,
    served: false,
    resolver: false,
    source: "OVERRIDE_DENY",
    state: "off",
    why: "override",
    actions: ["GRANT", "CLEAR"],
    detail: {
      planKey: "GROWTH",
      catalogVersionId: "c1",
      enforced: true,
      expiresAt: day(5),
      reason: "Part of a deal",
    },
  },
];

async function openSetup(page: Page) {
  await mockUnmockedBackoffice(page);
  await mockOverviewReads(page, TENANT_ID);
  const at = (p: string) => new RegExp(`/platform-admin/tenants/${TENANT_ID}${p}(\\?.*)?$`);
  await page.route(at(""), (route) =>
    json(route, {
      id: TENANT_ID,
      slug: "qa-setup-widths",
      name: "Acme Supply",
      status: "ACTIVE",
      plan: "BUSINESS",
      planKey: "GROWTH",
      trialEndsAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      deletedAt: null,
      businessName: "Acme Supply",
      subscription: null,
      counts: { users: 1, customers: 0, orders: 0, drivers: 0, routes: 0, products: 3 },
    }),
  );
  await page.route(at("/features/effective"), (route) =>
    json(route, {
      effective: EFFECTIVE,
      inputsHash: "hash-before-0001",
      recentlyEnded: [],
      windows: { recentlyEndedDays: 30, endingSoonDays: 7 },
    }),
  );
  await page.route(/\/platform-admin\/features\/registry(\?.*)?$/, (route) =>
    json(route, REGISTRY),
  );
  await page.route(at("/billing/pricing"), (route) =>
    json(route, {
      resolvable: true,
      planKey: "GROWTH",
      planName: "Growth",
      monthly: 199,
      annual: 1990,
      source: "catalog",
      currency: "usd",
      override: { monthly: null, annual: null },
      subscription: { stripeSubId: null, status: "none", periodEnd: null, billingInterval: null },
    }),
  );
  await page.route(at("/business-capabilities"), (route) =>
    json(route, { configured: true, matchedPreset: null }),
  );
  await page.route(/\/platform-admin\/business-profiles(\?.*)?$/, (route) =>
    json(route, { profiles: [] }),
  );
  for (const rest of ["/admin", "/addons", "/feature-overrides"]) {
    await page.route(at(rest), (route) => json(route, rest === "/admin" ? { admin: null } : []));
  }
  await page.route(/\/platform-admin\/audit-logs(\?.*)?$/, (route) =>
    json(route, { data: [], meta: { total: 0, pages: 1 } }),
  );
  await page.addInitScript((t) => window.localStorage.setItem("superAdminToken", t), token());
  await page.goto(`/admin/tenants/${TENANT_ID}?tab=setup`);
  await page
    .getByRole("navigation", { name: "Sections" })
    .getByRole("button", { name: /^Features/ })
    .click();
  await expect(page.getByRole("switch", { name: "Buyer portal" })).toBeVisible();
}

const shot = async (page: Page, name: string) => {
  if (PROOF_DIR) await page.screenshot({ path: path.join(PROOF_DIR, `${name}.png`) });
};

for (const width of [1280, 1366, 1440, 1920]) {
  test(`at ${width} a feature name is one line and a row is one line high`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await openSetup(page);
    const heights = await page
      .locator(".su-name")
      .evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().height)));
    expect(heights).toHaveLength(NAMES.length);
    for (const h of heights) expect(h).toBeLessThanOrEqual(44);
    const rows = await page
      .locator(".su-row:not([data-staged]) .su-line")
      .evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().height)));
    // an exception's second line (its reason) is the only reason a row is taller than 52 px
    expect(rows.filter((h) => h > 72)).toEqual([]);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    if (width === 1440) {
      await shot(page, "1440-02-features");
      await stageGrant(page);
      await shot(page, "1440-06-grant-staged");
    }
  });
}

test("at 1024 the sections sit above the rows and nothing scrolls sideways", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await openSetup(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  const sections = await page.getByRole("navigation", { name: "Sections" }).boundingBox();
  const firstRow = await page.locator(".su-row").first().boundingBox();
  expect(sections!.y + sections!.height).toBeLessThanOrEqual(firstRow!.y);
  await shot(page, "1024-02-features");
});

test("at 390 an exception's end date is not cut and nothing scrolls sideways", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openSetup(page);
  await shot(page, "390-02-features");
  const status = page.getByText(/^On · free until /);
  await expect(status).toBeVisible();
  const cut = await status.evaluate((el) => ({
    clipped: el.scrollWidth > el.clientWidth,
    right: el.getBoundingClientRect().right,
    vw: window.innerWidth,
  }));
  expect(cut.clipped).toBe(false);
  expect(cut.right).toBeLessThanOrEqual(cut.vw);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await stageGrant(page);
  await shot(page, "390-06-grant-staged");
  const bar = await page.getByRole("region", { name: "Unsaved changes" }).boundingBox();
  expect(bar!.x).toBeGreaterThanOrEqual(0);
  expect(bar!.x + bar!.width).toBeLessThanOrEqual(390);
  // the bar never covers the staged sentence or the unanswered end question
  const q = await page.getByRole("group", { name: "Give free until" }).boundingBox();
  expect(q!.y + q!.height).toBeLessThanOrEqual(bar!.y);
});

/** A2c: the review sheet at 1440 and 390 with two changes, one capture per confirm level; the dry run is stubbed and resolved. */
for (const [name, width, height] of [
  ["1440", 1440, 900],
  ["390", 390, 844],
] as const) {
  for (const confirm of ["none", "tick", "typed"] as const) {
    test(`at ${name} the review (confirm ${confirm}) shows the reason, the confirm and Save in view`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height });
      await openSetup(page);
      // registered after openSetup: the catch-all there would otherwise answer first
      await page.route(/\/features\/changes$/, (route) =>
        json(route, {
          inputsHash: "hash-before-0001",
          stale: false,
          changes: [],
          confirm,
          lost: [],
        }),
      );
      await page.getByRole("switch", { name: "Routes and drivers" }).click();
      await stageGrant(page);
      await page
        .getByRole("group", { name: "Give free until" })
        .getByRole("button", { name: /^30 days/ })
        .click();
      await page.locator("[data-review]").click();
      await expect(page.getByRole("dialog")).toBeVisible();
      await expect(page.getByText("Checking…")).toHaveCount(0);
      await page.getByRole("button", { name: "Free trial" }).click();
      await shot(page, `${name}-07-review-${confirm}`);
      const targets = [
        page.getByRole("group", { name: "Why are you making this change?" }),
        page.getByRole("button", { name: /^Save/ }),
      ];
      if (confirm === "tick") targets.push(page.getByRole("checkbox"));
      if (confirm === "typed")
        targets.push(page.getByRole("dialog").locator('input[type="text"]').last());
      for (const target of targets) {
        const box = await target.first().boundingBox();
        expect(box!.y).toBeGreaterThanOrEqual(0);
        expect(box!.y + box!.height).toBeLessThanOrEqual(height);
      }
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
    });
  }
}

/** Stages the grant, brings its row to the top and checks the end question is open with nothing preselected. */
async function stageGrant(page: Page) {
  await page.getByRole("switch", { name: "Repeat invoices" }).click();
  await page
    .locator('[data-key="recurring_invoices"]')
    .evaluate((el) => el.scrollIntoView({ block: "start" }));
  const group = page.getByRole("group", { name: "Give free until" });
  await expect(group).toBeVisible();
  await expect(group.locator('[aria-pressed="true"]')).toHaveCount(0);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r(null))));
}
