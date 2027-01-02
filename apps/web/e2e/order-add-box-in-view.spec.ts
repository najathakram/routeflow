/**
 * W-4026: on Edit order the box that adds a product stays on screen, just above the Save bar, and a line just
 * added is not under it. Before, the box lay below the last line: thousands of pixels down on a 20-line order.
 * The same for the "Add line item" row on Edit invoice, whose new row takes the cursor.
 * Every record is made here and addressed by its own id (tenant e2e-routeflow). Nothing is saved on the order.
 */
import {
  test,
  expect,
  type APIRequestContext,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";
import { setTenantCookie } from "./helpers/auth";
import { TENANT_SLUG } from "./helpers/constants";
import { apiBase, operatorAccessToken } from "./helpers/api";

// Playwright hides scrollbars; one is pressed here.
test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } });

const BASE = process.env.PLAYWRIGHT_BASE_URL ?? "";

async function edges(el: Locator) {
  const box = await el.boundingBox();
  if (!box) throw new Error("not on the page");
  return { top: box.y, bottom: box.y + box.height };
}

/** 21 products and a customer of this test's own. */
async function makeCatalog(
  page: Page,
  context: BrowserContext,
  request: APIRequestContext,
  size: { width: number; height: number },
) {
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
  const run = `${Date.now().toString(36)}${size.width}`; // short: three products fit in a list
  const products: { id: string; name: string }[] = [];
  for (let n = 1; n <= 21; n++) {
    products.push(
      await post("/products", {
        name: `E2E Add Box ${n} ${run}`,
        sku: `${n}${run}`, // the made-up one can be taken already
        unit: "unit",
        pricePerUnit: "5.00",
      }),
    );
  }
  const { customer } = await post("/customers", {
    username: `e2e_addbox_${run}`,
    businessName: `E2E Add Box ${run}`,
    contactName: "E2E Tester",
  });
  return { post, run, products, customer };
}

for (const size of [
  { width: 1440, height: 900 },
  { width: 1440, height: 600 },
  { width: 1366, height: 768 },
  { width: 390, height: 844 },
  { width: 390, height: 420 }, // a low window
  { width: 844, height: 340 }, // a phone on its side
]) {
  test.describe(`Edit order, 20 lines, ${size.width} x ${size.height}`, () => {
    test.use({ viewport: { ...size, height: Math.max(size.height, 600) } });

    test("the add box is on screen from the start, and a new line is above it", async ({
      page,
      context,
      request,
    }) => {
      const { post, run, products, customer } = await makeCatalog(page, context, request, size);
      const added = products.pop()!;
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

      // A low window gets low now: at its first height the box waits below the order's header.
      await page.setViewportSize(size);
      await input.click();

      await input.fill(added.name);
      const option = box.getByRole("button", { name: added.name }).first();
      await expect(option).toBeInViewport({ ratio: 1 });
      await option.click();

      await expect(lines).toHaveCount(21);
      await expect(lines.last()).toContainText(added.name);
      // In a low window a whole line is taller than the room there is.
      if (size.height >= 600)
        await expect
          .poll(async () => (await edges(lines.last())).bottom - (await edges(box)).top)
          .toBeLessThanOrEqual(1);
      await expect(lines.last()).toBeInViewport();
      await expect(input).toBeFocused();
      expect(await boxGap()).toBeLessThanOrEqual(1);

      // The whole of `el` is between the page's top bar and the Save bar.
      const main = page.locator("#main-content");
      const soft = expect.configure({ soft: true, timeout: 5_000 });
      const cutOff = async (el: Locator, floor: Locator) => {
        const at = await edges(el);
        return Math.round(
          Math.max(0, (await edges(main)).top - at.top, at.bottom - (await edges(floor)).top),
        );
      };
      // What a click in the middle of `el` would really hit.
      const reachable = (el: Locator) =>
        el.evaluate((node) => {
          const r = node.getBoundingClientRect();
          return node.contains(
            document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2),
          );
        });

      // A line's Substitute list is readable beside the box, without scrolling.
      const line = lines.nth(18);
      await line.getByRole("button", { name: "Substitute" }).click();
      const picker = line.getByPlaceholder("Search products…").locator("xpath=ancestor::div[2]");
      await expect(picker.getByRole("button").nth(5)).toBeAttached(); // the products are there
      const options = picker.locator("div.overflow-y-auto");
      expect.soft((await options.boundingBox())!.height).toBeGreaterThanOrEqual(80); // two products
      // On a phone on its side the search field, two products and Cancel are taller than the room.
      if (size.height >= 400)
        await soft
          .poll(() => cutOff(picker, box), "Substitute list, px cut off")
          .toBeLessThanOrEqual(1);
      await soft.poll(() => reachable(picker.getByRole("button").first())).toBe(true);
      await picker.getByRole("button", { name: "Cancel" }).click();

      // Scrolled to the end the box rests high: the results open where there is room.
      await main.evaluate((el) => el.scrollTo(0, el.scrollHeight));
      await input.fill(`E2E Add Box`);
      const results = box.locator("ul");
      await expect(results.getByRole("button").nth(5)).toBeAttached();
      await soft.poll(() => cutOff(results, saveBar), "results, px cut off").toBeLessThanOrEqual(1);
      await soft.poll(() => reachable(results.getByRole("button").first())).toBe(true);

      // A press on an empty spot of the results, then a drag of their scrollbar: they stay open, and scroll.
      const list = (await results.boundingBox())!;
      await page.mouse.click(list.x + list.width / 2, list.y + 2);
      await expect.soft(results).toBeVisible();
      const barX = list.x + list.width - 6;
      await page.mouse.move(barX, list.y + 25);
      await page.mouse.down();
      await page.mouse.move(barX, list.y + list.height - 10, { steps: 5 });
      await page.mouse.up();
      await expect(results).toBeVisible();
      await soft.poll(() => results.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);

      // A product made from the box: the message is off the box.
      await input.fill(`E2E New ${run}`);
      await results.getByRole("button", { name: /Create new product/ }).click();
      await page.getByPlaceholder("e.g. case, kg, unit").fill("unit");
      await page.getByPlaceholder("0.00", { exact: true }).last().fill("5");
      await page.getByRole("button", { name: "Create product" }).click();
      const message = page.getByRole("listitem").filter({ hasText: "Product created" });
      await expect(message).toBeVisible();
      await expect(lines).toHaveCount(22);
      const overlap = async () => {
        const [m, b] = [(await message.boundingBox())!, (await box.boundingBox())!];
        const beside = m.x >= b.x + b.width;
        return beside ? 0 : Math.min(m.y + m.height, b.y + b.height) - Math.max(m.y, b.y);
      };
      await soft
        .poll(overlap, { message: "message over the box, px", timeout: 2_000 })
        .toBeLessThanOrEqual(0);
    });
  });
}

for (const size of [
  { width: 1440, height: 900 },
  { width: 1440, height: 600 },
  { width: 390, height: 844 },
]) {
  test.describe(`Edit invoice, 20 lines, ${size.width} x ${size.height}`, () => {
    test.use({ viewport: size });

    test("the add row stays on screen, and the new row takes the cursor", async ({
      page,
      context,
      request,
    }) => {
      const { post, products, customer } = await makeCatalog(page, context, request, size);
      const added = products.pop()!;
      const invoice = await post("/invoices", {
        customerId: customer.id,
        items: products.map((p) => ({
          productId: p.id,
          description: p.name,
          qty: 1,
          unitPrice: 5,
        })),
      });

      await page.goto(`/invoices/${invoice.id}/edit`);
      const add = page.getByRole("button", { name: "Add line item" });
      const saveBar = page.getByTestId("edit-save-bar");
      await expect(add).toBeEnabled();
      await page.locator("fieldset").evaluate((el) => el.scrollIntoView()); // the first lines
      await expect
        .poll(async () => (await edges(add)).bottom - (await edges(saveBar)).top)
        .toBeLessThanOrEqual(1);

      await add.click();
      const search = page.getByPlaceholder("Description / product…");
      await expect(search).toBeFocused();
      await page.keyboard.type(added.name);
      const list = search.locator("xpath=..").locator("ul");
      await expect(list.getByRole("button").first()).toBeVisible();
      const [field, results] = [await edges(search), await edges(list)];
      expect(results.top).toBeGreaterThanOrEqual(field.bottom); // not over the typed words
      expect(results.bottom).toBeLessThanOrEqual((await edges(saveBar)).top + 1);
      await list.getByRole("button", { name: added.name }).first().click(); // nothing lies over it
      await expect(page.getByPlaceholder("Search for a product").last()).toHaveValue(added.name);
      // The row with its quantity and price is above the add row.
      const row = page.locator("fieldset > div.grid").last();
      expect((await edges(row)).bottom).toBeLessThanOrEqual((await edges(add)).top + 1);
      await expect(row).toBeInViewport({ ratio: 1 });
    });

    test("a click on a line low on the screen: what is typed shows its results", async ({
      page,
      context,
      request,
    }) => {
      const { post, run, products, customer } = await makeCatalog(page, context, request, size);
      const invoice = await post("/invoices", {
        customerId: customer.id,
        items: products.slice(0, 20).map((p) => ({
          productId: p.id,
          description: p.name,
          qty: 1,
          unitPrice: 5,
        })),
      });
      await page.goto(`/invoices/${invoice.id}/edit`);
      const add = page.getByRole("button", { name: "Add line item" });
      await expect(add).toBeEnabled();
      const main = page.locator("#main-content");
      const field = page.getByPlaceholder("Search for a product").nth(9);
      await expect(field).toBeEnabled();
      await field.evaluate((el) => el.scrollIntoView({ block: "center" }));
      // Down to 4 px above the add row, then a real press there: it scrolls nothing by itself.
      const low = (await edges(add)).top - (await edges(field)).bottom - 4;
      await main.evaluate((el, by) => el.scrollBy(0, -by), low);
      const at = (await field.boundingBox())!;
      await page.mouse.click(at.x + 20, at.y + at.height / 2);
      await expect(field).toBeFocused();

      await page.keyboard.press("ControlOrMeta+A");
      await page.keyboard.type(run[0]);
      const scrolled = () => main.evaluate((el) => el.scrollTop);
      const first = await scrolled();
      await page.keyboard.type(run.slice(1));
      const list = field.locator("xpath=..").locator("ul");
      const results = list.getByRole("button");
      await expect(results.nth(5)).toBeAttached();
      // The whole list is above the Save bar, and its third product shows (these take two lines each).
      const floor = (await edges(page.getByTestId("edit-save-bar"))).top;
      expect((await edges(list)).bottom).toBeLessThanOrEqual(floor);
      await expect(results.nth(2)).toBeInViewport();
      await expect(field).toBeInViewport({ ratio: 1 });
      expect(await scrolled()).toBe(first); // still while the next letters are typed
    });
  });
}

test.describe("Edit invoice, the last line of an undelivered order, 390 x 740", () => {
  const size = { width: 390, height: 740 }; // the line stands just above the add row
  test.use({ viewport: size });

  test("the message's Void invoice button is not under the add row", async ({
    page,
    context,
    request,
  }) => {
    const { post, products, customer } = await makeCatalog(page, context, request, size);
    const order = await post("/orders", {
      customerId: customer.id,
      status: "PENDING",
      items: [{ productId: products[0].id, qty: 1 }],
    });
    const [invoice] = await post(`/invoices/from-order/${order.id}`, {});
    await page.goto(`/invoices/${invoice.id}/edit`);
    const add = page.getByRole("button", { name: "Add line item" });
    await expect(add).toBeEnabled();
    await page.getByRole("button", { name: "Remove line" }).click();

    const voidIt = page.getByRole("button", { name: "Void invoice" });
    await expect(page.getByRole("status").filter({ has: voidIt })).toBeFocused();
    await expect
      .poll(async () => (await edges(voidIt)).bottom - (await edges(add)).top)
      .toBeLessThanOrEqual(0);
  });
});
