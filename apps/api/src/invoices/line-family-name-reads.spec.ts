import { readFileSync } from "fs";
import { join } from "path";
import { lineDisplayName, ORDER_LINE_NAME_SELECT } from "./invoice-line-name";
import { toBuyerView } from "../order-templates/buyer-template-view";

/**
 * W-2424: a read surface shows a variant line as "<Family> - <Variant>" (a plain product and an unlisted line are
 * unchanged), and every API read of a line's product selects what that needs.
 */
const variant = {
  name: "Mango",
  variantName: "Mango",
  parentProductId: "fam1",
  parent: { name: "Acme Pods" },
};

describe("lineDisplayName", () => {
  it("composes the family for a variant", () => {
    expect(lineDisplayName({ product: variant })).toBe("Acme Pods - Mango");
  });
  it("leaves a plain product its own name", () => {
    expect(lineDisplayName({ product: { name: "Widget" } })).toBe("Widget");
  });
  it("an unlisted line keeps its own name", () => {
    expect(lineDisplayName({ name: "Ad hoc", product: null })).toBe("Ad hoc");
    expect(lineDisplayName({ product: null })).toBeNull();
  });
  it("the shared select carries the parent's name and nothing wider", () => {
    expect(ORDER_LINE_NAME_SELECT.parent).toEqual({ select: { name: true } });
    expect(ORDER_LINE_NAME_SELECT.variantName).toBe(true);
  });
});

describe("toBuyerView", () => {
  it("hands a buyer the family name only, for a variant line", () => {
    const view = toBuyerView(
      {
        items: [
          {
            product: {
              id: "p1",
              name: "Mango",
              unit: "box",
              isActive: true,
              kind: "STANDARD",
              portalVisible: true,
              trackedCategoryId: null,
              variantName: "Mango",
              parentProductId: "fam1",
              parent: { name: "Acme Pods", portalVisible: true, isActive: true, tenantId: "t1" },
            },
          },
        ],
      },
      {
        visibility: { tenantId: "t1", restrictedIds: new Set() } as never,
        hiddenCategoryIds: new Set(),
      },
    );
    expect(view.items[0].product.parent).toEqual({ name: "Acme Pods" });
    expect(view.items[0].product.variantName).toBe("Mango");
  });
});

/** Files whose line reads must select the parent; a bare `{ name: true }` product select on a line fails. */
const API_SRC = join(__dirname, "..");
const READS = [
  "orders/order-list.ts",
  "orders/orders.service.ts",
  "routes/routes.constants.ts",
  "routes/routes.service.ts",
  "routes/delivery-lines.util.ts",
  "orders/counter-sale/counter-return-read.ts",
  "orders/order-revisions.ts",
  "returns/returns.service.ts",
];
const BARE_SELECT =
  /product: \{ select: \{ (?:id: true, )?name: true(?:, unit: true| sku: true|, sku: true)? \} \}/;

describe("line product reads select the family", () => {
  it.each(READS)("%s has no bare {name} product select on a line", (f) => {
    const src = readFileSync(join(API_SRC, f), "utf8")
      .split("\n")
      .filter((l) => !/RETURN_CREATE_LINE_SELECT|unitsPerBox: true, name: true/.test(l))
      .join("\n");
    expect(src).not.toMatch(BARE_SELECT);
  });
  it("the detector catches a planted bare select", () => {
    expect(
      BARE_SELECT.test("include: { product: { select: { id: true, name: true, unit: true } } }"),
    ).toBe(true);
  });
});
