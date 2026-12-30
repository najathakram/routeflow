/**
 * W-3584: a scan in a line's field on New bill, with real keys in real number boxes (jsdom has none).
 * The codes and products are made up, the lookup is answered here, late, and no bill is saved.
 * Role: OPERATOR (saved session). Tenant: the approved e2e-routeflow seed.
 */
import { expect, test, type Page } from "@playwright/test";
import { setTenantCookie } from "./helpers/auth";
import { HAS_E2E_SEED, SEED_SKIP_REASON } from "./helpers/constants";

const BASE = process.env.PLAYWRIGHT_BASE_URL ?? "https://routeflowweb-production.up.railway.app";
const CODES: Record<string, string> = {
  "733000000011": "E2E Scan Cola",
  "733000000035": "E2E Scan Bag",
  "733000000042": "E2E Scan Mug",
};
const [COLA, BAG, MUG] = Object.keys(CODES);

const box = (page: Page, name: "qty" | "cost", line = 0) => page.locator(`#vb-${name}-${line}`);
const names = (page: Page) => page.getByPlaceholder("Search product or scan barcode…");
const scan = async (page: Page, code: string) => {
  await page.keyboard.type(code, { delay: 5 });
  await page.keyboard.press("Enter");
};
/** A person's keys: slower than a scanner's. */
const type = (page: Page, figure: string) => page.keyboard.type(figure, { delay: 150 });

test.describe("Bill lines: a scan in a line's field (W-3584)", () => {
  test.skip(!HAS_E2E_SEED, SEED_SKIP_REASON); // tamper-ok: no seed on the nightly; skips with a reason

  let late = 0;
  test.beforeEach(async ({ context, page }) => {
    await setTenantCookie(context, BASE);
    late = 0;
    await page.route("**/api/v1/products/barcode/*", async (route) => {
      const code = decodeURIComponent(new URL(route.request().url()).pathname.split("/").pop()!);
      const name = CODES[code];
      await new Promise((next) => setTimeout(next, late));
      if (!name) return route.fulfill({ status: 404, json: { message: "Not found" } });
      const id = `00000000-0000-4000-8000-${code}`;
      const product = {
        id,
        name,
        unit: "unit",
        unitsPerBox: 1,
        averageCost: "2.5",
        isActive: true,
      };
      return route.fulfill({ json: product });
    });
    await page.goto("/vendor-bills");
    await page.getByRole("button", { name: "New bill" }).click();
    // Cola, 3 at 9.99.
    await names(page).click();
    await scan(page, COLA);
    await expect(names(page)).toHaveValue(CODES[COLA]);
    await box(page, "qty").fill("3");
    await box(page, "cost").fill("9.99");
    late = 1500;
  });

  test("Bag, 5, Mug before Bag's answer: the 5 stays, both count once", async ({ page }) => {
    await box(page, "qty").click();
    await scan(page, BAG);
    await expect(box(page, "qty")).toHaveValue("3");
    await page.waitForTimeout(400);
    await type(page, "5");
    await page.waitForTimeout(400);
    await scan(page, MUG);
    await expect(box(page, "qty")).toHaveValue("5");
    await expect(names(page)).toHaveCount(3);
    await expect(names(page).nth(1)).toHaveValue(CODES[BAG]);
    await expect(names(page).nth(2)).toHaveValue(CODES[MUG]);
    await expect(box(page, "qty")).toHaveValue("5");
    await expect(box(page, "qty", 1)).toHaveValue("1");
    await expect(box(page, "qty", 2)).toHaveValue("1");
    await expect(box(page, "cost")).toHaveValue("9.99");
  });

  test("figures typed in two boxes before the answer all stay", async ({ page }) => {
    await box(page, "qty").click();
    await scan(page, BAG);
    await page.waitForTimeout(350);
    await type(page, "5");
    await box(page, "cost").selectText();
    await type(page, "13.75");
    await box(page, "qty").selectText();
    await type(page, "7");
    await expect(names(page)).toHaveCount(2);
    await expect(box(page, "qty")).toHaveValue("7");
    await expect(box(page, "cost")).toHaveValue("13.75");
  });

  test("a quick answer, then a count: it goes over the old one", async ({ page }) => {
    late = 0;
    await box(page, "qty").click();
    await scan(page, BAG);
    await expect(names(page)).toHaveCount(2);
    await page.waitForTimeout(400);
    await type(page, "245");
    await expect(box(page, "qty")).toHaveValue("245");
  });

  test("a figure as long as a code is named, and Put it back writes it", async ({ page }) => {
    late = 0;
    await box(page, "qty").selectText();
    await type(page, "12345678");
    await expect(page.getByText("Item not found: 12345678").first()).toBeVisible();
    await expect(box(page, "qty")).toHaveValue("3");
    // The notice lies outside the open window, which hides it from roles.
    await page.locator("button", { hasText: "Put it back" }).click();
    await expect(box(page, "qty")).toHaveValue("12345678");
  });
});
