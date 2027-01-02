/**
 * W-4026: on Edit order the box that adds a product stays on screen, just above the Save bar, and a line just
 * added is not under it. Before, the box lay below the last line: thousands of pixels down on a 20-line order.
 * Every record is made here and addressed by its own id (tenant e2e-routeflow). Nothing is saved on the order.
 */
import { test, expect, type Locator } from "@playwright/test";
import { setTenantCookie } from "./helpers/auth";
import { TENANT_SLUG } from "./helpers/constants";
import { apiBase, operatorAccessToken } from "./helpers/api";

const BASE = process.env.PLAYWRIGHT_BASE_URL ?? "";

async function edges(el: Locator) {
  const box = await el.boundingBox();
  if (!box) throw new Error("not on the page");
  return { top: box.y, bottom: box.y + box.height };
}

for (const size of [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
]) {
  test.describe(`Edit order, 20 lines, ${size.width} px wide`, () => {
    test.use({ viewport: size });

    test("the add box is on screen from the start, and a new line is above it", async ({
      page,
      context,
      request,
    }) => {
      await setTenantCookie(context, BASE);
      await page.goto("/orders");
      const token = await operatorAccessToken(page);
      const post = async (path: string, data: object) => {
        const res = await request.post(`${apiBase(page.url())}/api/v1${path}`, {
          headers: { authorization: `Bearer ${token}`, "x-tenant-slug": TENANT_SLUG },
          data,
        });
        expect(res.ok(), `POST ${path} returned ${res.status()}`).toBe(true);
        return res.json();
      };
      const run = `${Date.now()}-${size.width}`;
      const products: { id: string; name: string }[] = [];
      for (let n = 1; n <= 21; n++) {
        products.push(
          await post("/products", {
            name: `E2E Add Box ${n} ${run}`,
            unit: "unit",
            pricePerUnit: "5.00",
          }),
        );
      }
      const added = products.pop()!;
      const { customer } = await post("/customers", {
        username: `e2e_addbox_${run}`,
        businessName: `E2E Add Box ${run}`,
        contactName: "E2E Tester",
      });
      const order = await post("/orders", {
        customerId: customer.id,
        status: "DRAFT",
        items: products.map((p) => ({ productId: p.id, qty: 1 })),
      });

      // A draft opens in Edit by itself.
      await page.goto(`/orders/${order.id}`);
      const input = page.getByPlaceholder("Scan barcode or type name…");
      const box = input.locator("xpath=ancestor::div[2]");
      const saveBar = page.getByTestId("edit-save-bar");
      const lines = page.locator("[data-line-id]");
      await expect(input).toBeEnabled();
      await expect(lines).toHaveCount(20);

      const boxGap = async () => (await edges(box)).bottom - (await edges(saveBar)).top;
      await expect.poll(boxGap).toBeLessThanOrEqual(1);
      expect(await page.locator("#main-content").evaluate((el) => el.scrollTop)).toBe(0);

      await input.fill(added.name);
      const option = box.getByRole("button", { name: added.name }).first();
      await expect(option).toBeInViewport({ ratio: 1 });
      await option.click();

      await expect(lines).toHaveCount(21);
      await expect(lines.last()).toContainText(added.name);
      await expect
        .poll(async () => (await edges(lines.last())).bottom - (await edges(box)).top)
        .toBeLessThanOrEqual(1);
      await expect(lines.last()).toBeInViewport();
      await expect(input).toBeFocused();
      expect(await boxGap()).toBeLessThanOrEqual(1);
    });
  });
}
