import { readFileSync } from "fs";
import { join } from "path";
import { lineDisplayName, ORDER_LINE_NAME_SELECT } from "./invoice-line-name";
import { toBuyerView } from "../order-templates/buyer-template-view";
import { toCustomerOrder } from "../common/staff-only-fields";
import { findAllOrdersImpl } from "../orders/order-list";
import { dropForeignParents, safeParentName } from "./invoice-line-name";
import { PORTAL_PARENT_SELECT } from "../buyer/buyer-product-visibility";
import { lineNameOf } from "../returns/returns.service";
import { readEditedOrder, planCancelledLines } from "../orders/order-edit-cancelled";
import { appendOrderRevisionInTx } from "../orders/order-revisions";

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
    expect(ORDER_LINE_NAME_SELECT.parent).toEqual({ select: { name: true, tenantId: true } });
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
              tenantId: "t1",
              variantName: "Mango",
              nameIsWhole: true,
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
    expect(view.items[0].product.nameIsWhole).toBe(true); // W-3743: the customer sees the staff's name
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
  "orders/order-edit-cancelled.ts",
];
const BARE_SELECT =
  /product: \{ select: \{ (?:id: true, )?name: true(?:, unit: true| sku: true|, sku: true)? \} \}/;

describe("line product reads select the family", () => {
  it.each(READS)("%s has no bare {name} product select on a line", (f) => {
    const src = readFileSync(join(API_SRC, f), "utf8").split("\n").join("\n");
    expect(src).not.toMatch(BARE_SELECT);
  });
  it("the detector catches a planted bare select", () => {
    expect(
      BARE_SELECT.test("include: { product: { select: { id: true, name: true, unit: true } } }"),
    ).toBe(true);
  });
});

const variantProduct = {
  id: "p1",
  tenantId: "t1",
  name: "Mango",
  unit: "each",
  unitsPerBox: null,
  variantName: "Mango",
  nameIsWhole: true,
  parentProductId: "fam1",
  parent: { name: "Acme Pods", tenantId: "t1", portalVisible: true, isActive: true },
};

describe("W-2424 buyer order read (toCustomerOrder)", () => {
  it("carries the family on a variant line, the parent's name only", () => {
    const out = toCustomerOrder({
      id: "o1",
      lineItems: [{ id: "l1", qty: 1, product: variantProduct }],
    }) as { lineItems: Array<{ product: Record<string, unknown> }> };
    const p = out.lineItems[0].product;
    expect(p.parent).toEqual({ name: "Acme Pods" });
    expect(p.variantName).toBe("Mango");
    expect(p.nameIsWhole).toBe(true); // W-3743: the customer sees the staff's name
    expect(p.parentProductId).toBe("fam1");
  });
  it("a plain product gains no parent", () => {
    const out = toCustomerOrder({
      id: "o1",
      lineItems: [{ id: "l1", qty: 1, product: { id: "p2", name: "Widget", unit: "each" } }],
    }) as { lineItems: Array<{ product: Record<string, unknown> }> };
    expect(out.lineItems[0].product).not.toHaveProperty("parent");
  });
});

describe("W-2424 portal parent select", () => {
  it("names the parent so a gate read can compose the line name", () => {
    expect(PORTAL_PARENT_SELECT.name).toBe(true);
  });
});

describe("W-2424 office message names (returns lineNameOf)", () => {
  it("a variant is named '<Family> - <Variant>'; a plain product and an unlisted line are unchanged", () => {
    const lines = [
      { productId: "p1", name: null, product: variantProduct },
      { productId: "p2", name: null, product: { name: "Widget" } },
      { productId: "p3", name: "Ad hoc", product: null },
    ];
    expect(lineNameOf(lines, "p1")).toBe("Acme Pods - Mango");
    expect(lineNameOf(lines, "p2")).toBe("Widget");
    expect(lineNameOf(lines, "p3")).toBe("Ad hoc");
  });
});

describe("W-2424 order-edit-cancelled", () => {
  it("the buyer refusal message names the family", async () => {
    const prisma = {
      forTenant: () => ({
        customer: { findFirst: jest.fn().mockResolvedValue({ id: "c1" }) },
        product: { findFirst: jest.fn().mockResolvedValue(variantProduct) },
      }),
    } as never;
    const err = await planCancelledLines(
      prisma,
      {
        customerId: "c1",
        lineItems: [{ id: "l1", productId: "p1", status: "CANCELLED" }] as never,
      },
      { items: [{ productId: "p1", qty: 1 }] } as never,
      { role: "CUSTOMER", sub: "u" } as never,
      false,
    ).catch((e) => e);
    expect(err.getResponse().message).toContain("Acme Pods - Mango");
  });
  it("the edit response selects the family (it feeds the order detail cache)", async () => {
    const findUnique = jest.fn().mockResolvedValue({ id: "o1", lineItems: [] });
    const db = {
      orderRevision: { aggregate: jest.fn().mockResolvedValue({ _max: { revisionNumber: 1 } }) },
      order: { findUnique },
    };
    await readEditedOrder({ forTenant: () => db } as never, "o1");
    const sel = findUnique.mock.calls[0][0].include.lineItems.include.product.select;
    expect(sel.parent).toEqual({ select: { name: true, tenantId: true } });
  });
});

describe("W-2424 order history line (revision snapshot)", () => {
  it("a variant line's snapshot name is composed; the line's own text still wins", async () => {
    const create = jest.fn().mockResolvedValue({});
    const db = {
      orderItem: {
        findMany: jest.fn().mockResolvedValue([
          {
            productId: "p1",
            name: null,
            product: variantProduct,
            qty: 1,
            unitPrice: 2,
            subtotal: 2,
          },
          { productId: null, name: "Ad hoc", product: null, qty: 1, unitPrice: 1, subtotal: 1 },
        ]),
      },
      orderRevision: {
        create,
        aggregate: jest.fn().mockResolvedValue({ _max: { revisionNumber: 0 } }),
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };
    await appendOrderRevisionInTx(
      db as never,
      "t1",
      "o1",
      undefined,
      { subtotal: 3, tax: 0, total: 3 },
      "EDIT",
    );
    const snap = create.mock.calls[0]?.[0]?.data?.snapshot;
    expect(snap?.lineItems?.map((l: { name: string }) => l.name)).toEqual([
      "Acme Pods - Mango",
      "Ad hoc",
    ]);
  });
});

describe("W-2424 / B1211: another tenant's family name never leaves", () => {
  const foreign = {
    ...variantProduct,
    tenantId: "t1",
    parent: { name: "Foreign Fam", tenantId: "t2" },
  };
  const own = { ...variantProduct, tenantId: "t1", parent: { name: "Acme Pods", tenantId: "t1" } };

  it("safeParentName: a same-tenant parent names the family, a foreign one does not", () => {
    expect(safeParentName(own)).toBe("Acme Pods");
    expect(safeParentName(foreign)).toBeNull();
    expect(lineDisplayName({ product: foreign })).toBe("Mango");
    expect(lineDisplayName({ product: own })).toBe("Acme Pods - Mango");
  });

  it("fails closed: a parent whose tenantId is null is dropped; only an ABSENT key is trusted (scrubbed upstream)", () => {
    const nulled = { ...own, parent: { name: "Acme Pods", tenantId: null } };
    expect(safeParentName(nulled)).toBeNull();
    expect(lineDisplayName({ product: nulled })).toBe("Mango");
    const scrubbed = { ...variantProduct, tenantId: undefined, parent: { name: "Acme Pods" } };
    expect(safeParentName(scrubbed)).toBe("Acme Pods");
    expect(dropForeignParents([{ product: { ...nulled } }])[0].product.parent).toBeNull();
  });

  it("dropForeignParents keeps only { name } of a same-tenant parent", () => {
    const rows = dropForeignParents([
      { lineItems: [{ product: { ...own } }, { product: { ...foreign } }] },
    ]);
    expect(rows[0].lineItems[0].product.parent).toEqual({ name: "Acme Pods" });
    expect(rows[0].lineItems[1].product.parent).toBeNull();
  });

  it("buyer order LIST: a cross-tenant parent's name is not in the response", async () => {
    const findMany = jest.fn().mockResolvedValue([
      {
        id: "o1",
        customerId: "cust-1",
        lineItems: [{ id: "l1", qty: 1, product: { ...foreign } }],
      },
    ]);
    const prisma: any = {
      getTenantId: () => "t1",
      forTenant: () => ({
        customer: { findFirst: jest.fn().mockResolvedValue({ id: "cust-1" }) },
        order: { findMany, count: jest.fn().mockResolvedValue(1) },
      }),
    };
    const res = await findAllOrdersImpl(
      prisma,
      {} as never,
      {
        sub: "u1",
        role: "CUSTOMER",
        tenantId: "t1",
      } as never,
    );
    const wire = JSON.stringify(res);
    expect(wire).not.toContain("Foreign Fam");
    expect(wire).not.toContain("t2");
  });

  it("buyer order LIST: a same-tenant parent still names the family", async () => {
    const findMany = jest
      .fn()
      .mockResolvedValue([
        { id: "o1", customerId: "cust-1", lineItems: [{ id: "l1", qty: 1, product: { ...own } }] },
      ]);
    const prisma: any = {
      getTenantId: () => "t1",
      forTenant: () => ({
        customer: { findFirst: jest.fn().mockResolvedValue({ id: "cust-1" }) },
        order: { findMany, count: jest.fn().mockResolvedValue(1) },
      }),
    };
    const res: any = await findAllOrdersImpl(
      prisma,
      {} as never,
      {
        sub: "u1",
        role: "CUSTOMER",
        tenantId: "t1",
      } as never,
    );
    expect(res.data[0].lineItems[0].product.parent).toEqual({ name: "Acme Pods" });
  });
});
