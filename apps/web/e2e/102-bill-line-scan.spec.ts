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
/** All keys at once: a scanner doesn't wait for a slow page either. */
const scan = (page: Page, code: string, end = "Enter") =>
  Promise.all(
    [...code, end]
      .filter(Boolean)
      .flatMap((key) => [page.keyboard.down(key), page.keyboard.up(key)]),
  );
/** The eye of the window, if it isn't that way already. */
const eye = async (page: Page, name: string) => {
  const button = page.getByRole("dialog").getByRole("button", { name, exact: true });
  if (await button.count()) await button.click();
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
    await page.route("**/api/v1/inventory/suppliers", (route) =>
      route.fulfill({
        json: ["Acme Supply", "7 Acme Street"].map((name, n) => ({ id: `s${n}`, name })),
      }),
    );
    await page.route("**/api/v1/inventory/purchase-orders?*", (route) =>
      route.fulfill({ json: { data: [{ id: "po1", poNumber: "PO-1", status: "SENT" }] } }),
    );
    await page.goto("/vendor-bills");
    await page.getByRole("button", { name: "New bill" }).click();
    // Cola, 3 at 9.99.
    await names(page).click();
    await scan(page, COLA);
    await expect(names(page)).toHaveValue(CODES[COLA]);
    await page.waitForTimeout(400); // what comes sooner than 0.3 s after a scan belongs to it
    await box(page, "qty").fill("3");
    await eye(page, "Show cost"); // a business may choose to start hidden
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

  /** What the bill holds: each line's product and count. */
  const bill = (page: Page) =>
    expect.poll(() =>
      names(page).evaluateAll((all) =>
        (all as HTMLInputElement[]).map((name) => {
          const line = name.closest("[data-line]")!;
          return `${name.value} ${line.querySelector<HTMLInputElement>("[id^=vb-qty]")!.value}`;
        }),
      ),
    );
  const [C, B, M] = Object.values(CODES);

  test.describe("the cursor left the line's fields", () => {
    test.beforeEach(async ({ page }) => {
      late = 0;
      await eye(page, "Hide cost");
    });
    /** The scan puts the old cost back, so the field hides again once it is left. */
    const scanInCost = async (page: Page) => {
      await box(page, "cost").click();
      await scan(page, BAG);
      await bill(page).toEqual([`${C} 3`, `${B} 1`]);
    };

    test("a scan in a hidden cost, then Qty: the next scan counts", async ({ page }) => {
      await scanInCost(page);
      await box(page, "qty").click();
      await expect(box(page, "qty")).toBeFocused();
      await expect(box(page, "cost")).toHaveCount(0);
      await scan(page, MUG);
      await bill(page).toEqual([`${C} 3`, `${B} 1`, `${M} 1`]);
    });

    test("a scan in a hidden cost, then Shift+Tab: the next scan counts", async ({ page }) => {
      await scanInCost(page);
      await page.keyboard.press("Shift+Tab");
      await expect(page.locator("#vb-pack-0")).toBeFocused();
      await scan(page, MUG);
      await bill(page).toEqual([`${C} 3`, `${B} 1`, `${M} 1`]);
    });

    test("a scan in a hidden cost, then 24 typed in Qty", async ({ page }) => {
      await scanInCost(page);
      await box(page, "qty").click();
      await page.keyboard.press("Control+a");
      await type(page, "24");
      await bill(page).toEqual([`${C} 24`, `${B} 1`]);
    });

    test("a scan in a cost, Tab to the bin, scan: the line stays", async ({ page }) => {
      await scanInCost(page);
      await page.keyboard.press("Tab");
      await scan(page, MUG);
      await bill(page).toEqual([`${C} 3`, `${B} 1`, `${M} 1`]);
    });

    for (const end of ["Enter", ""])
      test(`a click on empty space, then a scan ending ${end || "with no key"}`, async ({
        page,
      }) => {
        await page.getByText("Line items", { exact: true }).click();
        await scan(page, MUG, end);
        await bill(page).toEqual([`${C} 3`, `${M} 1`]);
      });

    test("Add Item, then a scan: no extra line", async ({ page }) => {
      await page.getByRole("button", { name: "Add Item" }).click();
      await scan(page, MUG);
      await bill(page).toEqual([`${C} 3`, " 1", `${M} 1`]);
    });

    test("a scan in the terms", async ({ page }) => {
      const terms = page.getByRole("combobox").filter({ hasText: "Net 30" });
      await terms.selectOption("Net 30");
      await terms.focus();
      await scan(page, MUG);
      await bill(page).toEqual([`${C} 3`, `${M} 1`]);
      await expect(terms).toHaveValue("Net 30");
    });

    test("a scan in the bill date; a date typed by hand stays", async ({ page }) => {
      const date = page.getByLabel("Bill date");
      await date.focus();
      await type(page, "12152026");
      await expect(date).toHaveValue("2026-12-15");
      await page.waitForTimeout(400);
      await date.blur();
      await date.focus();
      await page.keyboard.type("12162026", { delay: 60 });
      await expect(date).toHaveValue("2026-12-16");
      await page.waitForTimeout(400);
      await scan(page, MUG);
      await bill(page).toEqual([`${C} 3`, `${M} 1`]);
      await expect(date).toHaveValue("2026-12-16");
    });

    test("a scan in the supplier list, where one supplier starts with 7", async ({ page }) => {
      const supplier = page.locator("#bill-supplier");
      await supplier.selectOption("Acme Supply");
      await supplier.focus();
      await scan(page, MUG);
      await bill(page).toEqual([`${C} 3`, `${M} 1`]);
      await expect(supplier).toHaveValue("s0");
    });
  });

  test.describe("a saved draft in Edit", () => {
    const id = "00000000-0000-4000-8000-00000000d4af";
    const draft = {
      id,
      billNumber: "BILL-E2E-SCAN",
      supplierId: "s1",
      supplier: { id: "s1", name: "E2E Scan Supply" },
      status: "DRAFT",
      billDate: "2026-12-01",
      dueDate: "2026-12-31",
      totalOwed: 30,
      totalPaid: 0,
      items: [{ id: "i1", description: C, qty: 3, unitCost: 10, productId: "p1" }],
      payments: [],
      createdAt: "2026-12-01T10:00:00.000Z",
      updatedAt: "2026-12-01T10:00:00.000Z",
    };
    const products = (page: Page) =>
      expect.poll(() =>
        page
          .locator("[data-line]")
          .evaluateAll((all) => all.map((line) => line.querySelector("input")!.value)),
      );
    test.beforeEach(async ({ page }) => {
      late = 0;
      await page.route(`**/api/v1/vendor-bills/${id}`, (route) => route.fulfill({ json: draft }));
      await page.goto(`/vendor-bills/${id}`);
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      await products(page).toEqual([C]);
    });

    test("a click on empty space, then a scan", async ({ page }) => {
      await page.locator("label", { hasText: "Due date" }).click();
      await scan(page, MUG);
      await products(page).toEqual([C, M]);
    });

    test("a scan in the bill date", async ({ page }) => {
      const date = page.locator('[type="date"]').first();
      await date.focus();
      await scan(page, MUG);
      await products(page).toEqual([C, M]);
      await expect(date).toHaveValue("2026-12-01");
    });
  });
});
