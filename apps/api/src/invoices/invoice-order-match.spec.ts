import { ConflictException } from "@nestjs/common";
import { InvoiceStatus } from "@prisma/client";
import {
  OUT_OF_STEP_EDIT_COPY,
  assertInvoicesInStep,
  editCopyFor,
  isOutOfStepRefusal,
  judgeOrderInvoiceReach,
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
    });
  });

  it("an unlinked product-less line named like a live custom line is an order line (F1)", () => {
    const custom = item(null, 1, { productId: null, description: "Custom tray" });
    const inv = [{ id: "i1", items: [item("a", 6), custom] }];
    expect(judgeOrderInvoiceReach(inv, live, [line("a", 10, 6), line("b", 5, 0)])).toEqual({
      reach: "OUT_OF_STEP",
      invoiceId: "i1",
      reason: "UNLINKED_LINE",
    });
  });

  it("a hand-added fee line with skip false: OUT_OF_STEP (the writer bails; kept loud until PR-B)", () => {
    const fee = item(null, 1, { productId: null, description: "Delivery fee" });
    const inv = [{ id: "i1", items: [item("a", 10), fee] }];
    expect(judgeOrderInvoiceReach(inv, live, [line("a", 10, 10)])).toEqual({
      reach: "OUT_OF_STEP",
      invoiceId: "i1",
      reason: "UNLINKED_LINE",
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
    });
  });

  it("a held line whose linked billed qty differs from its invoicedQty: OUT_OF_STEP COUNT_MISMATCH", () => {
    const inv = [{ id: "i1", items: [item("a", 4)] }];
    expect(judgeOrderInvoiceReach(inv, live, [line("a", 10, 6), line("b", 5, 0)])).toEqual({
      reach: "OUT_OF_STEP",
      invoiceId: "i1",
      reason: "COUNT_MISMATCH",
    });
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
          items: [item("a", 6), ...(needsReview ? [item(null, 4)] : [])],
        },
        { id: "inv-draft", status: InvoiceStatus.DRAFT, items: [] },
      ]),
    },
  });

  it("an out-of-step order refuses with ORDER_INVOICES_NEED_REVIEW and the invoice to open (the DRAFT)", async () => {
    const err = await assertInvoicesInStep(db(true), "o-1", "msg").catch((e: unknown) => e);
    expect(isOutOfStepRefusal(err)).toBe(true);
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getResponse()).toMatchObject({
      code: "ORDER_INVOICES_NEED_REVIEW",
      message: "msg",
      invoiceId: "inv-draft",
    });
  });

  it("an order in step passes (guard)", async () => {
    await expect(assertInvoicesInStep(db(false), "o-1", "msg")).resolves.toBeUndefined();
  });
});
