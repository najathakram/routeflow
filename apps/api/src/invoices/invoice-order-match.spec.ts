import { ConflictException } from "@nestjs/common";
import { InvoiceStatus } from "@prisma/client";
import {
  OUT_OF_STEP_EDIT_COPY,
  assertInvoicesInStep,
  editCopyFor,
  isOutOfStepRefusal,
  judgeOrderInvoiceReach,
  pickOutOfStepInvoice,
} from "./invoice-order-match";

/**
 * B1659 A-20 (decision O2 AMENDED): the four reach answers of the ONE rule, on the shapes the panel named. Pure: the
 * invoices are the order's live invoices (oldest first), `live` the order's live lines, `held` the lines before the write.
 */
const line = (id: string, qty: number, invoicedQty: number, name = `Product ${id}`) => ({
  id,
  qty,
  invoicedQty,
  name,
});
const item = (orderItemId: string | null, qty: number, extra: Record<string, unknown> = {}) => ({
  orderItemId,
  productId: "p-1",
  systemKind: null,
  description: "Product",
  qty,
  ...extra,
});

describe("judgeOrderInvoiceReach (B1659 A-20: orderInvoiceReach answers)", () => {
  const live = [{ name: "Product a" }, { name: "Product b" }, { name: "Custom tray" }];

  it("no live invoice: NO_INVOICE", () => {
    expect(judgeOrderInvoiceReach([], live, [line("a", 10, 0)])).toEqual({ reach: "NO_INVOICE" });
  });

  it("clean and fully invoiced: REACHES (the in-place restatement rebuilds it)", () => {
    const inv = [{ id: "i1", items: [item("a", 10), item("b", 5)] }];
    expect(judgeOrderInvoiceReach(inv, live, [line("a", 10, 10), line("b", 5, 5)])).toEqual({
      reach: "REACHES",
    });
  });

  it("clean and part invoiced (a 6-of-10 partial, all linked): PART_IN_STEP", () => {
    const inv = [{ id: "i1", items: [item("a", 6)] }];
    expect(judgeOrderInvoiceReach(inv, live, [line("a", 10, 6), line("b", 5, 0)])).toEqual({
      reach: "PART_IN_STEP",
    });
  });

  it("part invoiced with an unlinked product line: OUT_OF_STEP UNLINKED_LINE (the prod shape)", () => {
    const inv = [{ id: "i1", items: [item("a", 6), item(null, 4)] }];
    expect(judgeOrderInvoiceReach(inv, live, [line("a", 10, 6), line("b", 5, 0)])).toEqual({
      reach: "OUT_OF_STEP",
      invoiceId: "i1",
      reason: "UNLINKED_LINE",
      nextStep: "CHANGE_INVOICE", // no status on these rows: not a DRAFT
    });
  });

  it("an unlinked product-less line named like a live custom line is an order line (F1)", () => {
    const custom = item(null, 1, { productId: null, description: "Custom tray" });
    const inv = [{ id: "i1", items: [item("a", 6), custom] }];
    expect(judgeOrderInvoiceReach(inv, live, [line("a", 10, 6), line("b", 5, 0)])).toEqual({
      reach: "OUT_OF_STEP",
      invoiceId: "i1",
      reason: "UNLINKED_LINE",
      nextStep: "CHANGE_INVOICE", // no status on these rows: not a DRAFT
    });
  });

  it("K-2 a fully invoiced DRAFT whose only unlinked line is a hand-added fee REACHES (quick-1430)", () => {
    const fee = item(null, 1, { productId: null, description: "Delivery fee" });
    const inv = [{ id: "i1", status: InvoiceStatus.DRAFT, items: [item("a", 10), fee] }];
    const lines = [{ ...line("a", 10, 10), productId: "p-1", status: "CONFIRMED" }];
    // Wrong value on master: { reach: "OUT_OF_STEP", invoiceId: "i1", reason: "UNLINKED_LINE" }.
    expect(judgeOrderInvoiceReach(inv, lines, [line("a", 10, 10)])).toEqual({ reach: "REACHES" });
  });

  it("a hand-added fee line on a SENT invoice with skip false: OUT_OF_STEP (the writer bails; stays loud)", () => {
    const fee = item(null, 1, { productId: null, description: "Delivery fee" });
    const inv = [{ id: "i1", status: InvoiceStatus.SENT, items: [item("a", 10), fee] }];
    expect(judgeOrderInvoiceReach(inv, live, [line("a", 10, 10)])).toEqual({
      reach: "OUT_OF_STEP",
      invoiceId: "i1",
      reason: "UNLINKED_LINE",
      nextStep: "CHANGE_INVOICE", // no status on these rows: not a DRAFT
    });
  });

  it("but a fee line on a part-billed order is no order line: PART_IN_STEP (A-5 guard)", () => {
    const fee = item(null, 1, { productId: null, description: "Delivery fee" });
    const inv = [{ id: "i1", items: [item("a", 6), fee] }];
    expect(judgeOrderInvoiceReach(inv, live, [line("a", 10, 6)]).reach).toBe("PART_IN_STEP");
  });

  it("one order line billed by two invoices: OUT_OF_STEP SHARED_LINE", () => {
    const inv = [
      { id: "i1", items: [item("a", 3)] },
      { id: "i2", items: [item("a", 3)] },
    ];
    expect(judgeOrderInvoiceReach(inv, live, [line("a", 10, 6)])).toEqual({
      reach: "OUT_OF_STEP",
      invoiceId: "i2",
      reason: "SHARED_LINE",
      nextStep: "CHANGE_INVOICE", // no status on these rows: not a DRAFT
    });
  });

  it("a held line whose linked billed qty differs from its invoicedQty: OUT_OF_STEP COUNT_MISMATCH", () => {
    const inv = [{ id: "i1", items: [item("a", 4)] }];
    expect(judgeOrderInvoiceReach(inv, live, [line("a", 10, 6), line("b", 5, 0)])).toEqual({
      reach: "OUT_OF_STEP",
      invoiceId: "i1",
      reason: "COUNT_MISMATCH",
      nextStep: "CHANGE_INVOICE", // no status on these rows: not a DRAFT
    });
  });
});

describe("judgeOrderInvoiceReach: the refusal's next step (B1659 lens-1636, N-4)", () => {
  const live = [{ name: "Product a" }, { name: "Custom tray" }];
  const draft = (id: string, items: ReturnType<typeof item>[]) => ({
    id,
    status: InvoiceStatus.DRAFT,
    items,
  });
  const sent = (id: string, items: ReturnType<typeof item>[]) => ({
    id,
    status: InvoiceStatus.SENT,
    items,
  });
  const orderLike = item(null, 1, { productId: null, description: "Custom tray" });
  const fee = item(null, 1, { productId: null, description: "Delivery fee" });
  const step = (a: ReturnType<typeof judgeOrderInvoiceReach>) => [
    a.reason,
    a.invoiceId,
    a.nextStep,
  ];

  it("an order-like unlinked line on a DRAFT: UPDATE_FROM_ORDER", () => {
    const inv = [draft("d1", [item("a", 10), orderLike])];
    expect(step(judgeOrderInvoiceReach(inv, live, [line("a", 10, 10)]))).toEqual([
      "UNLINKED_LINE",
      "d1",
      "UPDATE_FROM_ORDER",
    ]);
  });

  it("the same line on a SENT invoice: CHANGE_INVOICE", () => {
    const inv = [sent("s1", [item("a", 10), orderLike])];
    expect(step(judgeOrderInvoiceReach(inv, live, [line("a", 10, 10)]))).toEqual([
      "UNLINKED_LINE",
      "s1",
      "CHANGE_INVOICE",
    ]);
  });

  it("a hand-added fee line on a DRAFT whose guards fail (the writer bails on it): CHANGE_INVOICE", () => {
    const inv = [draft("d1", [item("a", 10), fee])];
    expect(step(judgeOrderInvoiceReach(inv, live, [line("a", 10, 10)]))).toEqual([
      "UNLINKED_LINE",
      "d1",
      "CHANGE_INVOICE",
    ]);
  });

  it("an unlinked line named like only a CANCELLED order line is not order-like: CHANGE_INVOICE (N-4, one order-like test)", () => {
    const liveWithCancelled = [
      { name: "Product a" },
      { name: "Old tray", status: "CANCELLED", invoicedQty: 2 },
    ];
    const cancelledName = item(null, 1, { productId: null, description: "Old tray" });
    const inv = [draft("d1", [item("a", 10), cancelledName])];
    expect(step(judgeOrderInvoiceReach(inv, liveWithCancelled, [line("a", 10, 10)]))).toEqual([
      "UNLINKED_LINE",
      "d1",
      "CHANGE_INVOICE",
    ]);
  });

  it("SHARED_LINE is always CHANGE_INVOICE, whatever the statuses", () => {
    const inv = [draft("d1", [item("a", 3)]), draft("d2", [item("a", 3)])];
    expect(step(judgeOrderInvoiceReach(inv, live, [line("a", 10, 6)]))).toEqual([
      "SHARED_LINE",
      "d2",
      "CHANGE_INVOICE",
    ]);
  });

  it("COUNT_MISMATCH with a DRAFT names the oldest live DRAFT: UPDATE_FROM_ORDER; with only SENT invoices: CHANGE_INVOICE", () => {
    const held = [line("a", 10, 6), line("b", 5, 0)];
    const withDraft = [sent("s1", [item("a", 4)]), draft("d1", [])];
    expect(step(judgeOrderInvoiceReach(withDraft, live, held))).toEqual([
      "COUNT_MISMATCH",
      "d1",
      "UPDATE_FROM_ORDER",
    ]);
    expect(step(judgeOrderInvoiceReach([sent("s1", [item("a", 4)])], live, held))).toEqual([
      "COUNT_MISMATCH",
      "s1",
      "CHANGE_INVOICE",
    ]);
  });

  it("an answer that is not a refusal carries no next step", () => {
    const inv = [draft("d1", [item("a", 10)])];
    expect(judgeOrderInvoiceReach(inv, live, [line("a", 10, 10)])).toEqual({ reach: "REACHES" });
  });

  it("the staff words follow the step; driver and buyer words never change", () => {
    expect(editCopyFor("OPERATOR", "CHANGE_INVOICE")).toBe(
      "Not saved. Changes to this order can't reach its invoices. Make the change on the invoice itself.",
    );
    expect(editCopyFor("OPERATOR", "UPDATE_FROM_ORDER")).toBe(OUT_OF_STEP_EDIT_COPY.staff);
    expect(editCopyFor("DRIVER", "CHANGE_INVOICE")).toBe(OUT_OF_STEP_EDIT_COPY.driver);
    expect(editCopyFor("CUSTOMER", "CHANGE_INVOICE")).toBe(OUT_OF_STEP_EDIT_COPY.buyer);
  });
});

describe("B1659 box 3: the edit refusal in the words of whoever made the edit", () => {
  it("driver, buyer and staff each get their own text", () => {
    expect(editCopyFor("DRIVER")).toBe(
      "This change can't be saved from the route. Ask the office to update this order. Your stop isn't affected.",
    );
    expect(editCopyFor("DRIVER")).not.toMatch(/The office will update this order/);
    expect(editCopyFor("CUSTOMER")).toBe(
      "We couldn't change this order. Contact your supplier to update it.",
    );
    expect(editCopyFor("OPERATOR")).toBe(OUT_OF_STEP_EDIT_COPY.staff);
    expect(editCopyFor("TENANT_ADMIN")).toBe(
      "Not saved. This order's invoice doesn't match its items, so this change can't reach it. Open the invoice and update it from the order, then save again.",
    );
  });
});

describe("assertInvoicesInStep (hand-over and Send gate)", () => {
  // invoicesNeedReview reads the order's lines and its live invoices; this db answers "a remainder beside an unlinked line".
  const db = (needsReview: boolean) => ({
    orderItem: {
      findMany: jest
        .fn()
        .mockResolvedValue([
          { id: "a", productId: "p-1", name: "Product a", qty: 10, invoicedQty: 6 },
        ]),
    },
    invoice: {
      findMany: jest.fn().mockResolvedValue([
        {
          id: "inv-sent",
          status: InvoiceStatus.SENT,
          createdAt: new Date("2026-12-01"),
          invoiceNumber: "INV-1",
          items: [item("a", 6), ...(needsReview ? [item(null, 4)] : [])],
        },
        {
          id: "inv-draft",
          status: InvoiceStatus.DRAFT,
          createdAt: new Date("2026-12-02"),
          invoiceNumber: "INV-2",
          items: [],
        },
      ]),
    },
  });

  it("an out-of-step order refuses with ORDER_INVOICES_NEED_REVIEW and names the invoice at fault (the SENT one, not the clean DRAFT)", async () => {
    const err = await assertInvoicesInStep(db(true), "o-1", "msg").catch((e: unknown) => e);
    expect(isOutOfStepRefusal(err)).toBe(true);
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getResponse()).toMatchObject({
      code: "ORDER_INVOICES_NEED_REVIEW",
      message: "msg",
      invoiceId: "inv-sent",
      reason: "UNLINKED_LINE",
    });
  });

  it("an order in step passes (guard)", async () => {
    await expect(assertInvoicesInStep(db(false), "o-1", "msg")).resolves.toBeUndefined();
  });
});

describe("pickOutOfStepInvoice (chair ruling 07:3xZ: which invoice the in-step 409 names)", () => {
  const lines = [line("a", 10, 6), line("b", 4, 0)];
  const inv = (
    id: string,
    status: string,
    createdAt: string,
    items: ReturnType<typeof item>[],
    invoiceNumber = id,
  ) => ({ id, status, createdAt: new Date(createdAt), invoiceNumber, items });
  const clean = (id: string, status: InvoiceStatus = InvoiceStatus.DRAFT, at = "2026-12-01") =>
    inv(id, status, at, [item("a", 6)]);
  const broken = (id: string, status: InvoiceStatus = InvoiceStatus.DRAFT, at = "2026-12-02") =>
    inv(id, status, at, [item("a", 6), item(null, 4, { description: "Product b" })]);

  it("two DRAFTs, the newer holds the unlinked line: names the newer", () => {
    expect(pickOutOfStepInvoice([clean("old"), broken("new")], lines)).toMatchObject({
      invoiceId: "new",
      reason: "UNLINKED_LINE",
    });
  });

  it("an issued invoice at fault beside a clean DRAFT: names the issued one", () => {
    expect(
      pickOutOfStepInvoice([broken("sent", InvoiceStatus.SENT), clean("draft")], lines),
    ).toMatchObject({ invoiceId: "sent", reason: "UNLINKED_LINE" });
  });

  it("several offenders: a DRAFT first, then the newest, then the higher invoiceNumber", () => {
    const sent = broken("sent", InvoiceStatus.SENT, "2026-12-05");
    const dOld = broken("d-old", InvoiceStatus.DRAFT, "2026-12-02");
    const dNew = broken("d-new", InvoiceStatus.DRAFT, "2026-12-03");
    expect(pickOutOfStepInvoice([sent, dOld, dNew], lines)?.invoiceId).toBe("d-new");
    expect(
      pickOutOfStepInvoice([sent, broken("s2", InvoiceStatus.SENT, "2026-12-06")], lines),
    ).toMatchObject({
      invoiceId: "s2",
    });
    const a = { ...broken("a-id", InvoiceStatus.SENT, "2026-12-02"), invoiceNumber: "INV-9" };
    const b = { ...broken("b-id", InvoiceStatus.SENT, "2026-12-02"), invoiceNumber: "INV-10" };
    expect(pickOutOfStepInvoice([a, b], lines)?.invoiceId).toBe("a-id"); // "INV-9" sorts after "INV-10" as text
  });

  it("the judge names none (nothing mis-linked): the open DRAFT, newest if several, else the newest live invoice", () => {
    const over = [line("a", 10, 12), line("b", 4, 0)];
    const draftOld = inv("d1", InvoiceStatus.DRAFT, "2026-12-01", [item("a", 12)]);
    const draftNew = inv("d2", InvoiceStatus.DRAFT, "2026-12-03", []);
    const sent = inv("s1", InvoiceStatus.SENT, "2026-12-05", []);
    const none = pickOutOfStepInvoice([draftOld, draftNew, sent], over);
    expect(none).toMatchObject({ invoiceId: "d2" });
    expect(none?.reason).toBeUndefined();
    expect(
      pickOutOfStepInvoice(
        [draftOld, sent].filter((i) => i.id !== "d1"),
        over,
      )?.invoiceId,
    ).toBe("s1");
  });

  it("no live invoice: nothing to name", () => {
    expect(pickOutOfStepInvoice([], lines)).toBeUndefined();
  });
});
