import { BadRequestException } from "@nestjs/common";
import {
  EDIT_BLOCKING_INVOICE_WHERE,
  EDIT_BLOCKING_STATUSES,
  editRevertRules,
  revertLinkedInvoicesToDraft,
} from "./order-edit-revert-set";
import { SETTLE_ADJUSTED_PAYMENT_WHERE } from "./settle-adjusted-payment";

/** SA-1144 case 21: the unit lane catches the refusal going missing (the DB spec is the only other net). */
describe("revertLinkedInvoicesToDraft refusal (SA-1144)", () => {
  /** The blocking read carries the shared fragment's OR; the revert read has status.in (SENT...); the lock read has neither. */
  const db = (
    held: Array<{ status: string; depositPercent?: number | null; [more: string]: unknown }>,
    sent: unknown[] = [],
  ) => {
    const calls: string[] = [];
    return {
      calls,
      invoice: {
        findMany: jest.fn(async ({ where }: any) => {
          if (where.OR) {
            calls.push("blocking-read");
            return held.map((h, i) => ({
              id: `i${i}`,
              invoiceNumber: `INV-${i}`,
              depositPercent: h.depositPercent ?? null,
              ...h,
            }));
          }
          if (where.status?.in) return sent;
          calls.push("lock-read");
          return [{ id: "i0" }];
        }),
        count: jest.fn().mockResolvedValue(2),
        update: jest.fn(),
      },
      invoicePayment: { count: jest.fn().mockResolvedValue(0) },
      order: { findFirst: jest.fn().mockResolvedValue({ status: "PENDING" }) },
      $executeRaw: jest.fn(async () => {
        calls.push("lock");
        return 0;
      }),
    };
  };

  it.each(["PAID", "PARTIAL", "WRITTEN_OFF", "SENT", "DRAFT"])(
    "an order whose invoice (%s) is found by the blocking read refuses with ORDER_EDIT_INVOICE_HAS_PAYMENTS and writes nothing",
    async (status) => {
      const d = db([{ status }]);
      const err = await revertLinkedInvoicesToDraft(d, "o1").catch((e) => e);
      expect(err).toBeInstanceOf(BadRequestException);
      expect(err.getResponse()).toMatchObject({ code: "ORDER_EDIT_INVOICE_HAS_PAYMENTS" });
      expect(d.invoice.update).not.toHaveBeenCalled();
    },
  );

  it("refuses under preflightOnly too; written off reads differently; a SENT invoice with a payment keeps F2's sentence", async () => {
    const wo = await revertLinkedInvoicesToDraft(db([{ status: "WRITTEN_OFF" }]), "o1", {
      preflightOnly: true,
    }).catch((e) => e);
    expect(wo.getResponse().message).toContain("written off");
    const sent = await revertLinkedInvoicesToDraft(db([{ status: "SENT" }]), "o1").catch((e) => e);
    expect(sent.getResponse().message).toBe(
      "This order can't be edited while invoice INV-0 has payments recorded. Void the invoice or remove its payments first.",
    );
  });

  it("no blocking invoice: nothing refuses", async () => {
    expect(await revertLinkedInvoicesToDraft(db([]), "o1")).toEqual([]);
  });

  it("the exempt deposit mirror (sole non-void invoice, PARTIAL) is not refused; a fully PAID one is, unless the office's edit takes it (W-3671)", async () => {
    const exempt = db([{ status: "PARTIAL", depositPercent: 30 }]);
    exempt.invoice.count.mockResolvedValue(1);
    expect(await revertLinkedInvoicesToDraft(exempt, "o1")).toEqual([]);
    const paid = db([{ status: "PAID", depositPercent: 30 }]);
    paid.invoice.count.mockResolvedValue(1);
    await expect(revertLinkedInvoicesToDraft(paid, "o1")).rejects.toBeInstanceOf(
      BadRequestException,
    );
    const office = { paidDeposit: "any" as const };
    expect(await revertLinkedInvoicesToDraft(paid, "o1", office)).toEqual([]);
    expect(paid.invoice.update).not.toHaveBeenCalled();
    for (const [other, count] of [
      [{ status: "PAID", depositPercent: 30 }, 2], // a second invoice
      [{ status: "PAID" }, 1], // no deposit
      [{ status: "WRITTEN_OFF", depositPercent: 30 }, 1],
    ] as const) {
      const d = db([other]);
      d.invoice.count.mockResolvedValue(count);
      await expect(revertLinkedInvoicesToDraft(d, "o1", office)).rejects.toThrow(/INV-0/);
    }
  });

  it("a deposit paid by its discounts follows any save that changes the goods, and no other (W-3647)", async () => {
    const lines = [{ subtotal: 0, discount: 20 }];
    const d = db([{ status: "PAID", depositPercent: 30, total: 0, items: lines, payments: [] }]);
    d.invoice.count.mockResolvedValue(1);
    expect(await revertLinkedInvoicesToDraft(d, "o1", { paidDeposit: true })).toEqual([]);
    await expect(revertLinkedInvoicesToDraft(d, "o1", { paidDeposit: false })).rejects.toThrow(
      /INV-0/,
    );
  });

  const HELD = { id: "l1", productId: "p1", qty: 10, unitPrice: 10, status: "PENDING" };
  const ORDER = { shippingFee: 5, lineItems: [HELD, { ...HELD, id: "l2", status: "CANCELLED" }] };
  const takes = (user: object | undefined, dto: object, opts?: object) =>
    editRevertRules(user, dto, opts, ORDER).paidDeposit === "any";

  it("only the office's own save takes a paid deposit along (W-3671)", () => {
    const office = { role: "OPERATOR" };
    const up = { items: [{ id: "l1", qty: 11 }] };
    expect(takes(office, up)).toBe(true);
    expect(takes({ role: "TENANT_ADMIN" }, up, { askOnly: {} })).toBe(true); // its total, asked
    for (const role of ["CUSTOMER", "DRIVER", "SUPER_ADMIN"])
      expect(takes({ role }, up)).toBe(false);
    expect(takes(undefined, up)).toBe(false);
    expect(takes(office, up, { keepSent: true })).toBe(true); // its save with a note (W-3887)
    expect(takes(office, up, { isCreateMerge: true })).toBe(false);
    expect(takes(office, up, { correction: {} })).toBe(false);
    expect(takes(office, { ...up, inlineReturn: { lines: [] } })).toBe(false);
    expect(takes(office, { ...up, invoiceUpdate: { invoiceId: "i1" } })).toBe(false);
    // everyone's save that changes the goods takes one paid by its discounts (W-3647); one that changes nothing takes none
    for (const [user, opts] of [
      [{ role: "CUSTOMER" }],
      [office, { isCreateMerge: true }],
    ] as const) {
      expect(editRevertRules(user, up, opts, ORDER).paidDeposit).toBe(true);
      expect(editRevertRules(user, { shippingFee: 5 }, opts, ORDER).paidDeposit).toBe(false);
    }
  });

  it.each<[string, object, boolean]>([
    ["a quantity", { items: [{ id: "l1", qty: 11 }] }, true],
    ["a price", { items: [{ id: "l1", unitPrice: 11 }] }, true],
    ["a price by the other id field", { items: [{ orderItemId: "l1", unitPrice: 11 }] }, true],
    ["a line taken off", { items: [{ id: "l1", action: "CANCEL" }] }, true],
    ["a new line", { items: [{ productId: "p2", qty: 1 }] }, true],
    ["a new fee", { shippingFee: 6 }, true],
    ["a fee taken off", { shippingFee: 0 }, true],
    [
      "applied credit beside a raised quantity",
      { items: [{ id: "l1", qty: 11 }], appliedCreditNotes: [{ creditNoteId: "c1" }] },
      true,
    ],
    ["nothing", {}, false],
    ["a note", { items: [{ id: "l1", notes: "x" }] }, false],
    ["an order note", { items: [], orderNotes: "x" }, false],
    ["the line as it is", { items: [{ id: "l1", qty: 10, unitPrice: 10, notes: "x" }] }, false],
    [
      "the line as it is, by the other id field",
      { items: [{ orderItemId: "l1", qty: 10 }] },
      false,
    ],
    ["the fee as it is", { shippingFee: 5 }, false],
    ["a full list as it is", { replaceAll: true, items: [{ id: "l1", qty: 10 }] }, false],
    [
      "a full list as it is, without ids",
      { replaceAll: true, items: [{ productId: "p1", qty: 10, unitPrice: 10 }] },
      false,
    ],
    [
      "a full list without ids, one more",
      { replaceAll: true, items: [{ productId: "p1", qty: 11 }] },
      true,
    ],
    [
      "a full list that names one line twice",
      {
        replaceAll: true,
        items: [
          { productId: "p1", qty: 10 },
          { productId: "p1", qty: 10 },
        ],
      },
      true,
    ],
    ["a full list that leaves the line out", { replaceAll: true, items: [] }, true],
    ["the same goods again, not a full list", { items: [{ productId: "p1", qty: 10 }] }, true],
    ["applied credit alone", { appliedCreditNotes: [{ creditNoteId: "c1" }] }, false],
  ])(
    "a paid deposit follows a save that changes the order's money: %s (W-3671)",
    (_n, dto, yes) => {
      expect(takes({ role: "OPERATOR" }, dto)).toBe(yes);
    },
  );

  it("Decision 1: under lockRows the invoices are locked BEFORE the blocking set is read", async () => {
    const d = db([{ status: "PAID" }]);
    await revertLinkedInvoicesToDraft(d, "o1", { lockRows: true }).catch(() => undefined);
    expect(d.calls).toEqual(["lock-read", "lock", "blocking-read"]);
  });

  it("the merge fragment and the edit refusal read one status list and one fragment (Decision 7)", () => {
    expect(EDIT_BLOCKING_STATUSES).toEqual(["PAID", "PARTIAL", "WRITTEN_OFF"]);
    expect(EDIT_BLOCKING_INVOICE_WHERE).toMatchObject({
      deliveryBatchId: null,
      status: { not: "VOID" },
      OR: [
        { status: { in: EDIT_BLOCKING_STATUSES } },
        { status: { not: "DRAFT" }, payments: { some: { status: { not: "VOID" } } } },
        {
          status: "DRAFT",
          payments: { some: { status: { not: "VOID" }, NOT: SETTLE_ADJUSTED_PAYMENT_WHERE } },
        },
      ],
    });
  });
});
