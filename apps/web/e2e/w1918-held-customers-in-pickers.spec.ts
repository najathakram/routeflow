/**
 * W-1918 / W-1925: a search that matches only an inactive or suspended customer names that customer and its state in ONE
 * row (with Activate) in the new-sale pickers, and never offers `Add "<typed>" as a new customer`.
 *
 * Role: OPERATOR on the e2e-routeflow tenant (the "operator" project's storage state). The customer search answers are
 * mocked with page.route on GET /api/v1/customers, so no customer is created or changed and no suspended fixture is
 * needed: the term "Acme Held" is answered per status the way the server does. PATCH /customers/:id/status is mocked too
 * and the test asserts the Activate click sends exactly { status: "ACTIVE" }.
 *
 * Runs at 1440 and 390 wide (phones load the web app).
 */
import { test, expect, type Page, type Route } from "@playwright/test";
import { setTenantCookie } from "./helpers/auth";

const BASE = process.env.PLAYWRIGHT_BASE_URL ?? "https://routeflowweb-production.up.railway.app";
const PARTIAL = "Acme Held";
const ROW = { id: "00000000-0000-4000-8000-000000001918", businessName: "Acme Held Foods" };
// The exact business name: only an exact-name search hides `Add as a new customer` (a partial hit keeps it).
const TERM = ROW.businessName;

async function mockCustomerSearch(page: Page, held: "INACTIVE" | "SUSPENDED" | null) {
  const patches: unknown[] = [];
  await page.route(/\/api\/v1\/customers\/[^/?]+\/status$/, async (route: Route) => {
    patches.push(route.request().postDataJSON());
    await route.fulfill({ json: { id: ROW.id, status: "ACTIVE" } });
  });
  await page.route(/\/api\/v1\/customers\?.*search=Acme/, async (route: Route) => {
    const status = new URL(route.request().url()).searchParams.get("status");
    const hit = held !== null && status === held;
    await route.fulfill({
      json: { data: hit ? [ROW] : [], meta: { total: hit ? 1 : 0, page: 1, limit: 1 } },
    });
  });
  return patches;
}

for (const vp of [
  { name: "1440", width: 1440, height: 900 },
  { name: "390", width: 390, height: 844 },
]) {
  test.describe(`W-1918 held customers in the pickers @${vp.name}`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    test.beforeEach(async ({ context }) => {
      await setTenantCookie(context, BASE);
    });

    for (const state of ["INACTIVE", "SUSPENDED"] as const) {
      test(`Create Order: a ${state.toLowerCase()} match is named, Activate only when inactive, Add only for a partial name`, async ({
        page,
      }) => {
        const patches = await mockCustomerSearch(page, state);
        await page.goto("/orders");
        await page
          .getByRole("button", { name: /new order/i })
          .first()
          .click();
        await expect(page.getByRole("heading", { name: "Create Order" })).toBeVisible({
          timeout: 10_000,
        });
        await page.getByPlaceholder("Search by business name…").fill(TERM);
        await expect(page.getByText(`${ROW.businessName} is ${state.toLowerCase()}.`)).toBeVisible({
          timeout: 10_000,
        });
        await expect(page.getByText("No customers found.")).toHaveCount(0);
        await expect(page.getByRole("button", { name: /as a new customer/ })).toHaveCount(0);
        await expect(page.getByRole("link", { name: "Open customer" })).toHaveAttribute(
          "href",
          `/customers/${ROW.id}`,
        );
        // a partial name still shows the held row but keeps the Add
        await page.getByPlaceholder("Search by business name…").fill(PARTIAL);
        await expect(
          page.getByText(`${ROW.businessName} is ${state.toLowerCase()}.`),
        ).toBeVisible();
        await expect(page.getByRole("button", { name: /as a new customer/ })).toHaveCount(1);
        await page.getByPlaceholder("Search by business name…").fill(TERM);
        await expect(
          page.getByText(`${ROW.businessName} is ${state.toLowerCase()}.`),
        ).toBeVisible();
        if (state === "SUSPENDED") {
          // link-only: Activate for a suspended customer stays on the customer page
          await expect(page.getByRole("button", { name: "Activate" })).toHaveCount(0);
          expect(patches).toHaveLength(0);
        } else {
          await page.getByRole("button", { name: "Activate" }).click();
          await expect.poll(() => patches.length).toBe(1);
          expect(patches[0]).toEqual({ status: "ACTIVE" });
        }
      });

      test(`Estimate: a ${state.toLowerCase()} match is named`, async ({ page }) => {
        await mockCustomerSearch(page, state);
        await page.goto("/estimates");
        await page
          .getByRole("button", { name: /new estimate/i })
          .first()
          .click();
        await page.getByPlaceholder("Search customers…").fill(TERM);
        await expect(page.getByText(`${ROW.businessName} is ${state.toLowerCase()}.`)).toBeVisible({
          timeout: 10_000,
        });
      });
    }

    test("Estimate: no match says so; a long search suggests a shorter one", async ({ page }) => {
      await mockCustomerSearch(page, null);
      await page.goto("/estimates");
      await page
        .getByRole("button", { name: /new estimate/i })
        .first()
        .click();
      const search = page.getByPlaceholder("Search customers…");
      await search.fill(TERM);
      await expect(page.getByText("No customers found.")).toBeVisible({ timeout: 10_000 });
      await search.fill(`Acme ${"x".repeat(60)}`);
      await expect(page.getByText("No customers found. Try a shorter search.")).toBeVisible({
        timeout: 10_000,
      });
      // the dropdown never overflows the dialog horizontally
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      );
      expect(overflow).toBe(false);
    });
  });
}
