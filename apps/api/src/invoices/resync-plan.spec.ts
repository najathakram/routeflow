import { InvoiceItemSystemKind } from "@prisma/client";
import { NSF_FEE_DESCRIPTION_PREFIX } from "../sales-agents/commission-math";
import { keptFeeLines, partitionInvoiceLines, RESYNC_ITEM_SELECT } from "./resync-plan";

/**
 * #2268 — `partitionInvoiceLines` skips a system NSF fee line instead of bailing, so an invoice
 * that carries one still resyncs after a post-delivery order edit. Every other bail is unchanged.
 */
describe("partitionInvoiceLines (#2268)", () => {
  const stamped = { orderItemId: null, systemKind: InvoiceItemSystemKind.NSF_FEE };
  const legacy = {
    orderItemId: null,
    systemKind: null,
    description: `${NSF_FEE_DESCRIPTION_PREFIX} check #1`,
  };

  it.each([
    ["a stamped NSF_FEE line", stamped],
    ["a legacy prefix-only NSF line", legacy],
  ])("skips %s and maps the order lines", (_n, nsf) => {
    const map = partitionInvoiceLines([{ id: "inv-1", items: [{ orderItemId: "oi-1" }, nsf] }]);
    expect(map).toEqual(new Map([["oi-1", "inv-1"]]));
  });

  it("an invoice holding ONLY an NSF line partitions clean (it owns no order line)", () => {
    const map = partitionInvoiceLines([
      { id: "inv-1", items: [{ orderItemId: "oi-1" }] },
      { id: "inv-2", items: [stamped] },
    ]);
    expect(map).toEqual(new Map([["oi-1", "inv-1"]]));
  });

  // SUPERSEDED for the guarded fee shape only, with the reason "a hand-added fee line on a DRAFT is kept with its
  // own tax (B1659 fee exit, quick-1430)": see the describe block at the end of this file. Without the order's live
  // lines the partition cannot vouch for a freeform line, so the call as it always was still bails.
  it("still bails on a freeform (non-NSF) line with no provenance when no live lines vouch for it", () => {
    const freeform = { orderItemId: null, systemKind: null, description: "Handling" };
    expect(
      partitionInvoiceLines([{ id: "inv-1", items: [{ orderItemId: "oi-1" }, stamped, freeform] }]),
    ).toBeNull();
  });

  it("still bails on a line billed by two invoices", () => {
    expect(
      partitionInvoiceLines([
        { id: "inv-a", items: [{ orderItemId: "oi-1" }, stamped] },
        { id: "inv-b", items: [{ orderItemId: "oi-1" }] },
      ]),
    ).toBeNull();
  });

  it("the resync's item select carries both isNsfLine reads", () => {
    expect(RESYNC_ITEM_SELECT).toMatchObject({ systemKind: true, description: true });
  });
});

/**
 * B1659 fee exit (quick-1430, K-3): a hand-added fee line is not an order line (INV-1 (a)). The partition keeps it,
 * not bails, only when ALL hold: (i) it sits on a DRAFT, (ii) every live custom order line is linked by a line on a live
 * invoice, (iii) the counts are clean (linked billed qty equals invoicedQty; no cancelled line with invoicedQty > 0
 * lacks a linked line). The discount mode is never read (W-989 lifted the old rule (iv)). Every other shape keeps today's bail.
 */
describe("partitionInvoiceLines: a hand-added fee line (B1659 fee exit, quick-1430)", () => {
  const fee = {
    orderItemId: null,
    systemKind: null,
    productId: null,
    description: "Delivery fee",
    qty: 1,
  };
  const cola = { orderItemId: "oi-1", productId: "p-1", description: "Cola", qty: 10 };
  const colaLine = {
    id: "oi-1",
    name: "Cola",
    productId: "p-1",
    status: "CONFIRMED",
    qty: 10,
    invoicedQty: 10,
  };
  const facts = (lines: any[]) => ({ lines });
  const draft = (items: any[], id = "inv-1") => ({ id, status: "DRAFT", items });
  const sent = (items: any[], id = "inv-s") => ({ id, status: "SENT", items });
  const MAP = new Map([["oi-1", "inv-1"]]);

  it("keeps a hand-added fee line on a DRAFT with clean counts (a partition without the fee)", () => {
    expect(partitionInvoiceLines([draft([cola, fee])], facts([colaLine]))).toEqual(MAP);
  });

  it("stays null: (a) a CANCELLED custom line with invoicedQty > 0 lacks a linked line, plus an unlinked X", () => {
    const gone = {
      id: "oi-9",
      name: "Tray",
      productId: null,
      status: "CANCELLED",
      qty: 2,
      invoicedQty: 2,
    };
    expect(
      partitionInvoiceLines([draft([cola, { ...fee, description: "X" }])], facts([colaLine, gone])),
    ).toBeNull();
  });

  const yLine = {
    id: "oi-2",
    name: "Y",
    productId: null,
    status: "CONFIRMED",
    qty: 5,
    invoicedQty: 5,
  };
  const yItem = (qty: number) => ({ orderItemId: "oi-2", productId: null, description: "Y", qty });
  const feeX = { ...fee, description: "X" };

  it("stays null: (b) a renamed custom line Y linked nowhere, plus X unlinked on the DRAFT: rule (ii)", () => {
    expect(partitionInvoiceLines([draft([cola, feeX])], facts([colaLine, yLine]))).toBeNull();
  });

  it("stays null: (b') Y linked on a SENT sibling so (ii) passes, its billed qty short of invoicedQty: rule (iii) alone", () => {
    expect(
      partitionInvoiceLines([draft([cola, feeX]), sent([yItem(3)])], facts([colaLine, yLine])),
    ).toBeNull();
  });

  it("control for (b'): Y linked on a SENT sibling at its full invoicedQty keeps the fee ((ii) is any live invoice)", () => {
    expect(
      partitionInvoiceLines([draft([cola, feeX]), sent([yItem(5)])], facts([colaLine, yLine])),
    ).toEqual(
      new Map([
        ["oi-1", "inv-1"],
        ["oi-2", "inv-s"],
      ]),
    );
  });

  it("stays null: (c) a fee on a SENT sibling", () => {
    expect(
      partitionInvoiceLines(
        [{ id: "inv-1", status: "SENT", items: [cola, fee] }],
        facts([colaLine]),
      ),
    ).toBeNull();
  });

  it("keeps the fee whatever the discount mode (W-989: the old rule (iv) is gone; the facts carry no mode)", () => {
    expect(partitionInvoiceLines([draft([cola, fee])], facts([colaLine]))).toEqual(MAP);
  });

  // R-1640 M1: (e) must be null from `orderLineTest` ALONE, with rules (ii) and (iii) both true. Here every live custom
  // order line is linked and billed at its invoicedQty, so removing `!isOrderLine(it)` from `keptFeeLines` turns e1 and
  // e2 red; each has a control of the same shape that keeps the line.
  const trayLine = {
    id: "oi-2",
    name: "Custom tray",
    productId: null,
    status: "CONFIRMED",
    qty: 1,
    invoicedQty: 1,
  };
  const trayItem = {
    orderItemId: "oi-2",
    productId: null,
    description: "Custom tray",
    qty: 1,
  };
  const unlinked = (extra: Record<string, unknown>) => ({ ...fee, ...extra });
  const MAP_TRAY = new Map([
    ["oi-1", "inv-1"],
    ["oi-2", "inv-1"],
  ]);

  it("stays null: (e1) an unlinked line named like a live custom order line, (ii) and (iii) both true", () => {
    const items = [cola, trayItem, unlinked({ description: "Custom tray" })];
    expect(partitionInvoiceLines([draft(items)], facts([colaLine, trayLine]))).toBeNull();
  });

  it("control for (e1): the same shape with a non-matching name keeps the line", () => {
    const items = [cola, trayItem, unlinked({ description: "Delivery fee" })];
    expect(partitionInvoiceLines([draft(items)], facts([colaLine, trayLine]))).toEqual(MAP_TRAY);
  });

  it("stays null: (e2) an unlinked line that carries a productId is order-like, clean counts", () => {
    const items = [cola, unlinked({ productId: "p-9", description: "Gum" })];
    expect(partitionInvoiceLines([draft(items)], facts([colaLine]))).toBeNull();
  });

  it("control for (e2): the same shape with no productId and a non-matching name keeps the line", () => {
    const items = [cola, unlinked({ productId: null, description: "Gum" })];
    expect(partitionInvoiceLines([draft(items)], facts([colaLine]))).toEqual(MAP);
  });

  // R-1640 M2: rule (ii) isolated. Y was renamed "Old" to "New" at invoicedQty 0 (the pre-delivery reconcile resets
  // counters to what linked lines bill), so (iii) is clean and "Old" is no order line by name. Only (ii) refuses: without
  // it "Old" is kept as a fee and "New" is billed again. The control links Y on the DRAFT at its invoicedQty.
  const newLine = { ...yLine, name: "New", invoicedQty: 0 };
  const oldItem = { ...fee, description: "Old" };

  // W-2743: another line survived the save (linked, invoicedQty > 0), so the unbilled line is new and the loose row is the fee.
  it("keeps the old line: (ii-iso) a new unlisted line beside a surviving linked line", () => {
    expect(partitionInvoiceLines([draft([cola, oldItem])], facts([colaLine, newLine]))).toEqual(
      MAP,
    );
  });

  it("stays null: (ii-iso) the same shape where no line survived (every invoicedQty 0)", () => {
    const fresh = { ...colaLine, id: "oi-1b", invoicedQty: 0 };
    expect(partitionInvoiceLines([draft([oldItem])], facts([fresh, newLine]))).toBeNull();
  });

  // W-2900: a refused visit empties the draft, so no line is billed and none was renamed, also when the refused one is gone.
  it("keeps the old line: (ii-iso) the same shape where a visit refused a line of the order", () => {
    const order = { deliveryMutations: [{ id: "dm-1" }] };
    const refused = { ...colaLine, invoicedQty: 0, order };
    const left = [draft([oldItem])];
    expect(partitionInvoiceLines(left, facts([refused, newLine]))).toEqual(new Map());
    const gone = { ...refused, status: "CANCELLED" };
    expect(partitionInvoiceLines(left, facts([gone, newLine]))).toEqual(new Map());
    expect(partitionInvoiceLines(left, facts([{ ...newLine, order }]))).toEqual(new Map()); // written anew
  });

  it("W-2743: a loose row with the unlisted line's exact name is that line, so the hand fee beside it is kept", () => {
    const loose = { ...fee, description: "New" };
    const kept = keptFeeLines([draft([loose, fee])], facts([newLine]), true); // before delivery
    expect([kept(fee, draft([])), kept(loose, draft([]))]).toEqual([true, false]);
  });

  it("W-2743: a typed row apart only by capitals and outer spaces stands for the unbilled line", () => {
    const loose = { ...fee, description: " new " };
    const kept = keptFeeLines([draft([loose, fee])], facts([newLine]));
    expect([kept(fee, draft([])), kept(loose, draft([]))]).toEqual([true, false]);
  });

  it.each([15, 20])(
    "W-2743: of two rows of the unbilled line's name the MANUAL one stands for it, in either order (typed %d)",
    (amount) => {
      const own = { ...fee, description: "New", priceType: "MANUAL", subtotal: 15 };
      const hand = { ...fee, description: "New", priceType: "STANDARD", subtotal: amount };
      for (const rows of [
        [own, hand],
        [hand, own],
      ]) {
        const kept = keptFeeLines([draft(rows)], facts([{ ...newLine, subtotal: amount }]), true);
        expect([kept(hand, draft([])), kept(own, draft([]))]).toEqual([true, false]);
      }
    },
  );

  it("control for (ii-iso): the same shape with Y linked on the DRAFT at its invoicedQty keeps the old line", () => {
    const items = [cola, yItem(5), oldItem];
    expect(
      partitionInvoiceLines([draft(items)], facts([colaLine, { ...newLine, invoicedQty: 5 }])),
    ).toEqual(
      new Map([
        ["oi-1", "inv-1"],
        ["oi-2", "inv-1"],
      ]),
    );
  });

  it("stays null: the linked billed quantity differs from invoicedQty (a removed item or a double bill)", () => {
    expect(
      partitionInvoiceLines([draft([cola, fee])], facts([{ ...colaLine, invoicedQty: 4 }])),
    ).toBeNull();
  });
});
