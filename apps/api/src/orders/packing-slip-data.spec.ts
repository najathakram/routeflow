/**
 * #3168 packing slips: the pure page builder (the PDF template is mocked under Jest, so everything
 * the slip decides lives here) and a source pin that the template prints no money.
 */
import * as fs from "fs";
import * as path from "path";
import { FulfillPath, OrderStatus } from "@prisma/client";
import {
  buildPackingSlipPages,
  buildSlipPages,
  classifyForSlip,
  classifyInvoiceForSlip,
  packLinesFor,
  PACKING_SLIP_INVOICE_LINE_SELECT,
  PACKING_SLIP_LINE_SELECT,
  type PackingSlipInvoiceLike,
} from "./packing-slip-data";
import { invoiceLinesInOrder } from "../invoices/invoice-line-position";
import { statusChangedLine } from "./order-status-lines";

const seller = { businessName: "Acme Wholesale", addressLine1: "1 Main St", city: "Town" } as any;
const order = (over: any = {}) => ({
  id: "o1",
  orderNumber: "SO-1",
  status: OrderStatus.OUT_FOR_DELIVERY,
  fulfillPath: FulfillPath.SHIP,
  shippingCarrier: "UPS",
  shippingTrackingNumber: "1Z999",
  customer: {
    businessName: "Shop One",
    contactName: "Pat",
    addresses: [{ line1: "9 Elm", city: "Ville", state: "CA", zip: "90001", isDefault: true }],
  },
  items: [
    {
      id: "i1",
      name: "Widget",
      qty: 12,
      boxes: 2,
      pieces: 0,
      unitLabel: null,
      status: "PENDING",
      unitPrice: 5,
      subtotal: 60,
      product: null,
    },
    {
      id: "i2",
      name: "Gone",
      qty: 1,
      boxes: 0,
      pieces: 1,
      unitLabel: null,
      status: "CANCELLED",
      unitPrice: 9,
      subtotal: 9,
      product: null,
    },
    {
      id: "i3",
      name: "Cased",
      qty: 3,
      boxes: 3,
      pieces: 0,
      unitLabel: "Case",
      status: "PENDING",
      unitPrice: 7,
      subtotal: 21,
      product: null,
    },
  ],
  ...over,
});

describe("classifyForSlip", () => {
  it("SHIP + live -> null", () => expect(classifyForSlip(order())).toBeNull());
  it("non-SHIP -> NOT_CARRIER_ORDER", () =>
    expect(classifyForSlip(order({ fulfillPath: FulfillPath.ROUTE }))).toBe("NOT_CARRIER_ORDER"));
  it("cancelled -> NOT_CONFIRMED", () =>
    expect(classifyForSlip(order({ status: OrderStatus.CANCELLED }))).toBe("NOT_CONFIRMED"));
});

describe("buildPackingSlipPages", () => {
  it("one page per order, in order", () => {
    const pages = buildPackingSlipPages(
      [order(), order({ id: "o2", orderNumber: "SO-2" })],
      seller,
    );
    expect(pages.map((p) => p.orderNumber)).toEqual(["SO-1", "SO-2"]);
  });
  it("drops cancelled lines and shows qty in the line's display unit", () => {
    const [p] = buildPackingSlipPages([order()], seller);
    expect(p.lines.map((l) => l.name)).toEqual(["Widget", "Cased"]);
    expect(p.lines[1].qtyText).toMatch(/3\s*Case/i);
  });
  it("carries carrier, tracking and the ship-to block", () => {
    const [p] = buildPackingSlipPages([order()], seller);
    expect(p.carrier).toBe("UPS");
    expect(p.trackingNumber).toBe("1Z999");
    expect(p.shipTo).toEqual(expect.arrayContaining(["Shop One", "9 Elm"]));
  });
  const withMarkers = (status: string) => {
    const base = order();
    return order({
      status,
      items: [
        { ...base.items[0], backorderedPieces: "3" },
        { ...base.items[0], name: "Zero", backorderedPieces: "0" },
        { ...base.items[0], name: "Legacy" },
        { ...base.items[0], name: "Struck", status: "CANCELLED", backorderedPieces: "3" },
      ],
    } as never);
  };
  it("SA-716 M1: the slip prints NO backorder tag by default (it is customer-facing)", () => {
    const [p] = buildPackingSlipPages([withMarkers("PENDING")], seller);
    expect(p.lines.map((l) => l.backordered)).toEqual([false, false, false]);
  });
  it("opted in (PR2 policy): tag only on a live order's live line carrying pieces", () => {
    const [p] = buildPackingSlipPages([withMarkers("CONFIRMED")], seller, { showBackorder: true });
    expect(p.lines.map((l) => l.backordered)).toEqual([true, false, false]);
  });
  it.each(["DELIVERED", "DRAFT", "CANCELLED"])("opted in, still no tag on a %s order", (s2) => {
    const [p] = buildPackingSlipPages([withMarkers(s2)], seller, { showBackorder: true });
    expect(p.lines.every((l) => !l.backordered)).toBe(true);
  });
  it("NO money field anywhere on a page", () => {
    const json = JSON.stringify(buildPackingSlipPages([order()], seller));
    expect(json).not.toMatch(/unitPrice|subtotal|price|total|amount|tax|"5"|\$/i);
    for (const l of buildPackingSlipPages([order()], seller)[0].lines) {
      expect(Object.keys(l).sort()).toEqual(["backordered", "name", "qtyText", "sku"]);
    }
  });
  it("the template source prints no money", () => {
    const src = fs.readFileSync(path.join(__dirname, "packing-slip-pdf-template.tsx"), "utf8");
    expect(src).not.toMatch(
      /unitPrice|subtotal|taxAmount|\btotal\b|price|fmt\(|toFixed|\$\{?\s*\d/i,
    );
  });

  it("prefers the SHIPPING address over a default billing one, then falls back (#3168 d)", () => {
    const billing = {
      line1: "1 Bill",
      city: "B",
      state: "CA",
      zip: "1",
      isDefault: true,
      addressType: "BILLING",
    };
    const shipping = {
      line1: "2 Ship",
      city: "S",
      state: "CA",
      zip: "2",
      isDefault: false,
      addressType: "SHIPPING",
    };
    const withShip = buildPackingSlipPages(
      [
        order({
          customer: { businessName: "Shop", contactName: "Pat", addresses: [billing, shipping] },
        }),
      ],
      seller,
    )[0];
    expect(withShip.shipTo).toContain("2 Ship");
    expect(withShip.shipTo).not.toContain("1 Bill");
    const billingOnly = buildPackingSlipPages(
      [order({ customer: { businessName: "Shop", contactName: "Pat", addresses: [billing] } })],
      seller,
    )[0];
    expect(billingOnly.shipTo).toContain("1 Bill");
  });
});

// IF-6a: a slip from an invoice prints THAT invoice's own lines; a slip from an order prints the order.
const invItem = (over: any = {}) => ({
  description: "Widget",
  qty: 6,
  boxes: null,
  pieces: null,
  unitLabel: null,
  systemKind: null,
  product: null,
  unitPrice: 5,
  lineTotal: 30,
  taxAmount: 1,
  discountAmount: 0,
  ...over,
});
const invoice = (over: any = {}): PackingSlipInvoiceLike =>
  ({
    id: "inv2",
    invoiceNumber: "INV-2",
    status: "SENT",
    shippingCarrier: null,
    shippingTrackingNumber: null,
    customer: order().customer,
    order: {
      id: "o1",
      orderNumber: "SO-1",
      status: OrderStatus.CONFIRMED,
      fulfillPath: FulfillPath.SHIP,
    },
    items: [invItem({ qty: 4 })],
    total: 20,
    balanceDue: 20,
    ...over,
  }) as any;
const tenOrder = () =>
  order({
    items: [
      {
        name: "Widget",
        qty: 10,
        boxes: null,
        pieces: null,
        unitLabel: null,
        status: "PENDING",
        product: null,
      },
    ],
  });

describe("IF-6a packLinesFor / invoice slips", () => {
  it("order of 10 billed as invoices of 6 and 4, slip for the second invoice", () => {
    const first = packLinesFor({
      kind: "invoice",
      invoice: invoice({ id: "inv1", items: [invItem()] }),
    });
    const second = packLinesFor({ kind: "invoice", invoice: invoice() });
    expect(first.map((l) => l.qtyText)).toEqual(["6"]);
    expect(second.map((l) => l.qtyText)).toEqual(["4"]);
    expect(packLinesFor({ kind: "order", order: tenOrder() }).map((l) => l.qtyText)).toEqual([
      "10",
    ]);
  });

  it("credit note for 2 of 10, then a slip from the invoice", () => {
    // A credit note is never read: the slip prints the invoice's own 10.
    const inv = invoice({ items: [invItem({ qty: 10 })], creditNotes: [{ items: [{ qty: 2 }] }] });
    expect(packLinesFor({ kind: "invoice", invoice: inv }).map((l) => l.qtyText)).toEqual(["10"]);
  });

  it("boxed invoice line, 3 cases of 24", () => {
    const inv = invoice({
      items: [invItem({ qty: 72, boxes: 3, pieces: 0, unitsPerBox: 24, unitLabel: "Case" })],
    });
    expect(packLinesFor({ kind: "invoice", invoice: inv })[0].qtyText).toBe("3 Cases");
  });

  it("system lines (a bounce fee) are not packed", () => {
    const inv = invoice({
      items: [invItem(), invItem({ description: "Fee", systemKind: "NSF_FEE" })],
    });
    expect(packLinesFor({ kind: "invoice", invoice: inv }).map((l) => l.name)).toEqual(["Widget"]);
  });

  it("order-less invoice prints its own lines", () => {
    const inv = invoice({ order: null });
    expect(classifyInvoiceForSlip(inv)).toBeNull();
    const pages = buildSlipPages([{ kind: "invoice", invoice: inv }], seller);
    expect(pages).toHaveLength(1);
    expect(pages[0].heading).toBe("For invoice INV-2");
    expect(pages[0].lines.map((l) => l.qtyText)).toEqual(["4"]);
  });

  it("an order page names the order", () => {
    expect(buildSlipPages([{ kind: "order", order: order() }], seller)[0].heading).toBe(
      "For order SO-1",
    );
  });

  it("a void invoice gets no slip", () => {
    expect(classifyInvoiceForSlip(invoice({ status: "VOID" }))).toBe("NOT_CONFIRMED");
  });

  it("ROUTE order with orders.packingSlipAllPaths on", () => {
    const route = order({ fulfillPath: FulfillPath.ROUTE });
    expect(classifyForSlip(route, { allPaths: true })).toBeNull();
    expect(buildSlipPages([{ kind: "order", order: route }], seller)).toHaveLength(1);
    const inv = invoice({ order: { ...invoice().order, fulfillPath: FulfillPath.ROUTE } });
    expect(classifyInvoiceForSlip(inv, { allPaths: true })).toBeNull();
  });

  it("guard: ROUTE order with the key off", () => {
    expect(classifyForSlip(order({ fulfillPath: FulfillPath.ROUTE }))).toBe("NOT_CARRIER_ORDER");
    expect(classifyForSlip(order({ fulfillPath: FulfillPath.ROUTE }), { allPaths: false })).toBe(
      "NOT_CARRIER_ORDER",
    );
    const inv = invoice({ order: { ...invoice().order, fulfillPath: FulfillPath.ROUTE } });
    expect(classifyInvoiceForSlip(inv)).toBe("NOT_CARRIER_ORDER");
  });

  it("guard: slip page has no price, tax, discount, total or balance key", () => {
    const pages = buildSlipPages(
      [
        { kind: "invoice", invoice: invoice() },
        { kind: "order", order: order() },
      ],
      seller,
    );
    const keys = new Set<string>();
    const walk = (v: unknown) => {
      if (v && typeof v === "object") {
        for (const [k, x] of Object.entries(v)) {
          keys.add(k);
          walk(x);
        }
      }
    };
    walk(pages);
    for (const k of keys) expect(k).not.toMatch(/price|tax|discount|total|balance|amount/i);
    expect(JSON.stringify(pages)).not.toMatch(/"(5|30|20)"|\$/);
  });
});

// R-893 (SA-1058 MUST 2): a slip from an invoice lists its lines in the ONE shown order, the PDF's
// (`invoiceLinesInOrder`): a legacy position-less invoice A-Z, a positioned one by position. The DB read
// order (createdAt) never decides it.
describe("IF-6a invoice slip line order = the invoice PDF's", () => {
  const line = (id: string, description: string, over: any = {}) =>
    invItem({
      id,
      description,
      productId: `p-${id}`,
      createdAt: new Date(`2026-11-0${id}`),
      ...over,
    });

  it("a legacy invoice with no line positions prints A-Z, as its PDF does", () => {
    const items = [
      line("1", "Zebra crackers"),
      line("2", "Apple juice"),
      line("3", "Mango slices"),
    ];
    const inv = invoice({ items });
    const pdf = invoiceLinesInOrder(items as any).map((l: any) => l.description);
    const slip = packLinesFor({ kind: "invoice", invoice: inv }).map((l) => l.name);
    expect(pdf).toEqual(["Apple juice", "Mango slices", "Zebra crackers"]);
    expect(slip).toEqual(pdf);
  });

  it("a positioned invoice prints by position, as its PDF does", () => {
    const items = [
      line("1", "Apple juice", { position: 2 }),
      line("2", "Mango slices", { position: 0 }),
      line("3", "Zebra crackers", { position: 1 }),
    ];
    const slip = packLinesFor({ kind: "invoice", invoice: invoice({ items }) }).map((l) => l.name);
    expect(slip).toEqual(["Mango slices", "Zebra crackers", "Apple juice"]);
  });
});

describe("W-2167 slip names and order", () => {
  it("a legacy bare-name variant line prints with its family, grouped with it", () => {
    const fam = (parent: string, variant: string) => ({
      name: variant,
      variantName: variant,
      parentProductId: `fam-${parent}`,
      parent: { name: parent },
    });
    const inv = invoice({
      items: [
        invItem({
          id: "x1",
          productId: "p1",
          description: "Bravo - Strawberry",
          product: fam("Bravo", "Strawberry"),
        }),
        invItem({
          id: "x2",
          productId: "p2",
          description: "Mango",
          product: fam("Alpha", "Mango"),
        }),
        invItem({
          id: "x3",
          productId: "p3",
          description: "Alpha - Strawberry",
          product: fam("Alpha", "Strawberry"),
        }),
      ],
    });
    expect(packLinesFor({ kind: "invoice", invoice: inv }).map((l) => l.name)).toEqual([
      "Alpha - Mango",
      "Alpha - Strawberry",
      "Bravo - Strawberry",
    ]);
  });
});

describe("W-2719 Total by product on a slip", () => {
  const flavor = (id: string, variantName: string, parentTenant = "t1") => ({
    id,
    name: variantName,
    variantName,
    parentProductId: "fam",
    tenantId: "t1",
    parent: { name: "Acme Pod", tenantId: parentTenant },
    unit: "each",
    unitsPerBox: 10,
  });
  const line = (id: string, variantName: string, qty: number, over: object = {}) => ({
    name: null,
    productId: id,
    product: flavor(id, variantName),
    qty,
    boxes: 0,
    pieces: qty,
    unitLabel: null,
    status: "PENDING",
    ...over,
  });
  const two = () =>
    order({
      items: [
        line("a", "Grape", 12),
        line("b", "Lime", 8),
        line("c", "Mint", 99, { status: "CANCELLED" }),
      ],
    } as never);
  const invoiceTwo = () =>
    invoice({
      items: [
        // split as stored: a bare line of a boxed product has no sure total (W-2776)
        invItem({
          id: "1",
          productId: "a",
          product: flavor("a", "Grape"),
          qty: 12,
          boxes: 0,
          pieces: 12,
        }),
        invItem({
          id: "2",
          productId: "b",
          product: flavor("b", "Lime"),
          qty: 8,
          boxes: 0,
          pieces: 8,
        }),
        invItem({ id: "3", description: "Fee", systemKind: "NSF_FEE" }),
      ],
    });
  const docs = () => [
    { kind: "order" as const, order: two() },
    { kind: "invoice" as const, invoice: invoiceTwo() },
  ];

  it("lists the family on an order slip and an invoice slip, without cancelled or system lines", () => {
    for (const page of buildSlipPages(docs(), seller, { productTotals: true })) {
      expect(page.productTotals?.map((r) => [r.name, r.headline])).toEqual([
        ["Acme Pod", "20 pcs"],
      ]);
      expect(JSON.stringify(page)).not.toMatch(/price|amount|tax|discount|subtotal|\$/i);
    }
  });

  it("adds no key when the slip is not picked", () => {
    for (const page of buildSlipPages(docs(), seller)) {
      expect(page).not.toHaveProperty("productTotals");
    }
  });

  it("a parent in another business is never named", () => {
    const foreign = order({
      items: [
        line("a", "Grape", 1, { product: flavor("a", "Grape", "t2") }),
        line("a", "Grape", 2, { product: flavor("a", "Grape", "t2") }),
      ],
    } as never);
    const [page] = buildSlipPages([{ kind: "order", order: foreign }], seller, {
      productTotals: true,
    });
    expect(page.productTotals?.map((r) => r.name)).toEqual(["Grape"]);
  });

  it("names an order slip's lines with their family, so they match the rows", () => {
    const typed = {
      name: "Loose candy",
      productId: null,
      product: null,
      qty: 1,
      status: "PENDING",
    };
    const foreign = line("c", "Mint", 1, { product: flavor("c", "Mint", "t2") });
    const nameless = { name: null, productId: null, product: null, qty: 1, status: "PENDING" };
    const o = order({ items: [line("a", "Grape", 1), foreign, typed, nameless] } as never);
    expect(packLinesFor({ kind: "order", order: o }).map((l) => l.name)).toEqual([
      "Acme Pod - Grape",
      "Mint",
      "Loose candy",
      "Item",
    ]);
  });

  it("reads what the count needs, and no money column", () => {
    for (const select of [PACKING_SLIP_LINE_SELECT, PACKING_SLIP_INVOICE_LINE_SELECT]) {
      expect(select).toMatchObject({
        productId: true,
        unitsPerBox: true,
        packLabel: true,
        baseLabel: true,
        product: { select: { id: true, unit: true, unitsPerBox: true } },
      });
      expect(Object.keys(select).join()).not.toMatch(/price|total|tax|discount|amount/i);
    }
  });
});

describe("W-3737 packed of ordered", () => {
  const ordered = (over: object = {}) => ({
    id: "li1",
    productId: "p1",
    qty: 10,
    boxes: null,
    pieces: null,
    unitLabel: null,
    status: "PENDING",
    ...over,
  });
  const slip = (line: object, orderItem: object | null, inv: object = {}) =>
    buildSlipPages(
      [
        {
          kind: "invoice",
          invoice: invoice({ items: [invItem({ productId: "p1", orderItem, ...line })], ...inv }),
        },
      ],
      seller,
    )[0];
  const cases = (n: number, over: object = {}) => ({
    qty: n * 12,
    boxes: n,
    pieces: 0,
    unitsPerBox: 12,
    unitLabel: "Case",
    ...over,
  });
  const each = (n: number) => ({ qty: n, unitsPerBox: 1, unitLabel: "Piece" });

  it.each([
    ["the first part", { qty: 4 }, ordered(), "4 of 10"],
    ["the second part", { qty: 6 }, ordered(), "6 of 10"],
    ["counts as the database gives them", { qty: "4.000" }, ordered({ qty: "10.000" }), "4 of 10"],
    ["a part weight", { qty: 2.5 }, ordered({ qty: 7.25 }), "2.5 of 7.25"],
    ["a unit", cases(1), ordered(cases(3)), "1 Case of 3 Cases"],
    [
      "boxes and pieces",
      { qty: 14, boxes: 1, pieces: 2, unitsPerBox: 12 },
      ordered({ qty: 24, boxes: 2, pieces: 0 }),
      "1 box + 2 pcs of 2 boxes",
    ],
    [
      "pieces of a case",
      { qty: 4, boxes: 0, pieces: 4, unitsPerBox: 12 },
      ordered(cases(1)),
      "4 pcs of 1 Case",
    ],
    ["another unit", each(4), ordered(cases(1)), "4 Piece of 1 Case"],
  ])("%s", (_, line, orderItem, want) => {
    const page = slip(line, orderItem);
    expect(page.lines[0].qtyText).toBe(want);
    expect(page.qtyTitle).toBe("Packed of ordered");
  });

  it.each([
    ["all of it", { qty: 10 }, ordered(), "10"],
    ["all of it, in another unit", each(12), ordered(cases(1)), "12 Piece"],
    ["more than ordered", { qty: 4 }, ordered({ qty: 3 }), "4"],
    ["more than ordered, though the raw number is smaller", cases(2), ordered(each(20)), "2 Cases"],
    ["a line added on the invoice", { qty: 4 }, null, "4"],
    ["another product", { qty: 4 }, ordered({ productId: "p2" }), "4"],
    ["a cancelled order line", { qty: 4 }, ordered({ status: "CANCELLED" }), "4"],
    // a bare count may be boxes, the other is pieces: which one is more is not known
    ["one bare count, one in pieces", { qty: 4 }, ordered({ qty: 24, boxes: 2, pieces: 0 }), "4"],
  ])("%s: the billed count alone", (_, line, orderItem, want) => {
    const page = slip(line, orderItem);
    expect(page.lines[0].qtyText).toBe(want);
    expect(page.qtyTitle).toBe("To pack");
  });

  const two = { qty: 2, orderItem: null };
  it.each([
    // staff add a second line of the product; the back-sync raises the order line to 12
    ["a second line added on the invoice", ordered({ qty: 12 }), { qty: 10 }, two, ["10", "2"]],
    ["two lines of one order line", ordered(), { qty: 6 }, { qty: 4 }, ["6", "4"]],
    ["part weights", ordered({ qty: 0.8 }), { qty: 0.7 }, { qty: 0.1 }, ["0.7", "0.1"]],
    ["pieces beside boxes", ordered(cases(2)), cases(1), each(12), ["1 Case", "12 Piece"]],
    ["together still a part", ordered(), { qty: 4 }, two, ["4 of 10", "2"]],
    [
      "another order line of the product",
      ordered(),
      { qty: 4 },
      { qty: 6, orderItem: ordered({ id: "li2", qty: 6 }) },
      ["4 of 10", "6"],
    ],
    [
      "another product",
      ordered(),
      { qty: 4 },
      { ...two, productId: "p2", qty: 6 },
      ["4 of 10", "6"],
    ],
    [
      "a line RouteFlow wrote",
      ordered(),
      { qty: 4 },
      { ...two, qty: 6, systemKind: "NSF_FEE" },
      ["4 of 10"],
    ],
    [
      "one can't be compared",
      ordered(),
      { qty: 4 },
      { ...each(2), orderItem: null },
      ["4", "2 Piece"],
    ],
  ])("one invoice, two lines: %s", (_, orderItem, first, second, want) => {
    const items = [first, second].map((l, position) =>
      invItem({ id: `ii${position}`, position, productId: "p1", orderItem, ...l }),
    );
    const page = slip({}, null, { items });
    expect(page.lines.map((l) => l.qtyText)).toEqual(want);
    expect(page.qtyTitle).toBe(want[0].includes(" of ") ? "Packed of ordered" : "To pack");
  });

  it("a cancelled order has nothing more to come: the billed count alone", () => {
    const order = { ...invoice().order, status: OrderStatus.CANCELLED };
    expect(slip({ qty: 4 }, ordered(), { order }).lines[0].qtyText).toBe("4");
  });

  it("an order's own slip keeps the whole count and its title", () => {
    const [page] = buildSlipPages([{ kind: "order", order: tenOrder() }], seller);
    expect([page.lines[0].qtyText, page.qtyTitle]).toEqual(["10", "To pack"]);
  });
});

describe("W-3737 order notes", () => {
  const notes = `Gate 4, ring twice${statusChangedLine(OrderStatus.CONFIRMED, "by phone")}\nNo peanuts`;
  const docs = (n: string | null) => [
    { kind: "order" as const, order: order({ notes: n }) },
    { kind: "invoice" as const, invoice: invoice({ order: { ...invoice().order, notes: n } }) },
  ];

  it("on: the person's words, on the order's slip and on its invoice's", () => {
    for (const page of buildSlipPages(docs(notes), seller, { notes: true }))
      expect(page.notes).toBe("Gate 4, ring twice\nNo peanuts");
  });

  it("off, or not asked for: nothing", () => {
    for (const opts of [{}, { notes: false }])
      for (const page of buildSlipPages(docs(notes), seller, opts))
        expect(page).not.toHaveProperty("notes");
  });

  it.each([null, "", " \n ", statusChangedLine(OrderStatus.CONFIRMED, "by phone")])(
    "on, nothing typed (%j): nothing",
    (n) => {
      for (const page of buildSlipPages(docs(n), seller, { notes: true }))
        expect(page).not.toHaveProperty("notes");
    },
  );

  it("on, RouteFlow's own first line: only what was typed below it", () => {
    const own = "Auto-generated from standing order: Acme weekly";
    for (const page of buildSlipPages(docs(own), seller, { notes: true }))
      expect(page).not.toHaveProperty("notes");
    for (const page of buildSlipPages(docs(`${own}\nGate 4`), seller, { notes: true }))
      expect(page.notes).toBe("Gate 4");
  });

  it("on, an invoice without an order: nothing", () => {
    const doc = { kind: "invoice" as const, invoice: invoice({ order: null }) };
    expect(buildSlipPages([doc], seller, { notes: true })[0]).not.toHaveProperty("notes");
  });
});
