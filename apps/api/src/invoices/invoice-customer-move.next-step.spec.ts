import { InvoiceStatus } from "@prisma/client";
import {
  MOVE_CLOSED_MESSAGE,
  MOVE_COUNTER_SALE_MESSAGE,
  MOVE_PAID_REOPEN_MESSAGE,
  MOVE_PAID_REOPEN_ORDER_MESSAGE,
  MOVE_EXTERNAL_PAYMENT_COPY,
  MOVE_SENT_PAYMENT_MESSAGE,
  MOVE_UNCLEARED_MESSAGE,
  MOVE_WRITTEN_OFF_MESSAGE,
  refusalError,
  type CustomerMoveFacts,
} from "./invoice-customer-move";
import { externalPaidOn, revertRefusal, voidRefusal } from "./invoice-send-guard";

/**
 * W-1909 PR-2 fix round: every NOT_DRAFT / money refusal names a step the server will accept. The step it names is run
 * against the same guard that would judge it (revertRefusal, voidRefusal), so a dead end fails here.
 */
const facts = (over: Partial<CustomerMoveFacts>): CustomerMoveFacts =>
  ({
    livePayments: 0,
    externalPaid: 0,
    externalPending: false,
    order: null,
    target: { name: "Acme Two" },
    ...over,
  }) as CustomerMoveFacts;

const body = (reason: never, status: string, f: CustomerMoveFacts) => {
  try {
    refusalError(reason, status, f);
  } catch (e) {
    return (e as { getResponse: () => Record<string, unknown> }).getResponse();
  }
  throw new Error("did not refuse");
};

describe("a refusal never names a step the server refuses", () => {
  it.each(["SENT", "VIEWED", "OVERDUE"])(
    "%s with no payment row: Revert to draft, and revertRefusal allows it",
    (st) => {
      const b = body("NOT_DRAFT" as never, st, facts({}));
      expect(b.nextStep).toBe("REVERT_TO_DRAFT");
      expect(revertRefusal(st as InvoiceStatus, 0)).toBeNull();
    },
  );

  it("a cleared cash payment on a sent invoice: reverse or refund first, no step", () => {
    const rows = [{ method: "CASH", amount: 25, status: "PAID" }];
    const b = body(
      "NOT_DRAFT" as never,
      "SENT",
      facts({ livePayments: 1, externalPaid: externalPaidOn(rows) }),
    );
    expect(b).toMatchObject({
      message: MOVE_SENT_PAYMENT_MESSAGE,
      nextStep: null,
      externalPayment: true,
    });
    expect(revertRefusal(InvoiceStatus.SENT, 1)).not.toBeNull(); // Revert would have been refused
  });

  it("a post-dated check that has not cleared: says so, no step", () => {
    const rows = [{ method: "CHECK", amount: 25, status: "PENDING" }];
    const b = body(
      "NOT_DRAFT" as never,
      "OVERDUE",
      facts({ livePayments: 1, externalPaid: externalPaidOn(rows), externalPending: true }),
    );
    expect(b).toMatchObject({
      message: MOVE_UNCLEARED_MESSAGE,
      nextStep: null,
      paymentUncleared: true,
    });
  });

  it("a sent invoice with a credit only: the void step, and voidInvoice's guard allows it", () => {
    const rows = [{ method: "CREDIT_NOTE", amount: 25, status: "PAID" }];
    const b = body(
      "NOT_DRAFT" as never,
      "SENT",
      facts({ livePayments: 1, externalPaid: externalPaidOn(rows) }),
    );
    expect(b).toMatchObject({
      message: MOVE_CLOSED_MESSAGE,
      nextStep: "VOID_INVOICE",
      creditOnly: true,
    });
    expect(voidRefusal(externalPaidOn(rows))).toBeNull();
  });

  it("a part-paid invoice with cash: the payment sentence, no Void", () => {
    const b = body("NOT_DRAFT" as never, "PARTIAL", facts({ livePayments: 1, externalPaid: 25 }));
    expect(b).toMatchObject({ message: MOVE_EXTERNAL_PAYMENT_COPY.message, nextStep: null });
  });

  it("a written-off invoice never says Void it (void refuses it): a new invoice, no step", () => {
    const b = body("NOT_DRAFT" as never, "WRITTEN_OFF", facts({}));
    expect(b).toMatchObject({ message: MOVE_WRITTEN_OFF_MESSAGE, nextStep: null });
    expect(String(b.message)).not.toMatch(/Void it/);
  });

  it("ORDER_LINKED with external money carries externalPayment too, so the client drops its Void button", () => {
    const b = body("ORDER_LINKED" as never, "DRAFT", facts({ livePayments: 1, externalPaid: 25 }));
    expect(b.externalPayment).toBe(true);
  });

  it("OTHER_INVOICE names the order's live invoice", () => {
    const order = {
      status: "DELIVERED",
      otherLiveInvoices: 1,
      otherInvoice: { id: "inv-live", invoiceNumber: "INV-0042" },
    };
    const b = body("ORDER_LINKED" as never, "VOID", facts({ order: order as never }));
    expect(b).toMatchObject({
      detail: "OTHER_INVOICE",
      otherInvoice: { id: "inv-live", invoiceNumber: "INV-0042" },
    });
  });

  it("ORDER_STATUS carries the order's own status, so a client can tell an open order from a cancelled one", () => {
    const stop = { status: "IN_PROGRESS" }; // W-3910: part delivered alone no longer refuses; the driver there does
    const order = {
      status: "PARTIALLY_DELIVERED",
      otherLiveInvoices: 0,
      routeRunStopId: "s",
      stop,
    };
    const b = body("ORDER_LINKED" as never, "VOID", facts({ order: order as never }));
    expect(b).toMatchObject({ detail: "ORDER_STATUS", orderStatus: "PARTIALLY_DELIVERED" });
  });

  it("a PAID invoice with cash names Reopen invoice first (Void payment is hidden on PAID); PARTIAL keeps Void payment", () => {
    const rows = [{ method: "CASH", amount: 25, status: "PAID" }];
    const f = facts({ livePayments: 1, externalPaid: externalPaidOn(rows) });
    expect(body("NOT_DRAFT" as never, "PAID", f)).toMatchObject({
      message: MOVE_PAID_REOPEN_MESSAGE,
      nextStep: null,
      externalPayment: true,
    });
    expect(body("NOT_DRAFT" as never, "PARTIAL", f)).toMatchObject({
      message: MOVE_EXTERNAL_PAYMENT_COPY.message,
    });
  });

  it("a post-dated check that has not cleared: the uncleared sentence on PARTIAL, the reopen path on PAID (Void payment is hidden there)", () => {
    const rows = [{ method: "CHECK", amount: 25, status: "PENDING" }];
    const f = facts({
      livePayments: 1,
      externalPaid: externalPaidOn(rows),
      externalPending: true,
    });
    expect(body("NOT_DRAFT" as never, "PARTIAL", f)).toMatchObject({
      message: MOVE_UNCLEARED_MESSAGE,
      paymentUncleared: true,
    });
    expect(body("NOT_DRAFT" as never, "PAID", f)).toMatchObject({
      message: MOVE_PAID_REOPEN_MESSAGE,
    });
  });

  it("a PAID walk-in counter sale: the plain sentence and a walkInSale flag, never the reopen path the guard refuses", () => {
    const rows = [{ method: "CASH", amount: 25, status: "PAID" }];
    const f = facts({
      orderId: "o-1",
      livePayments: 1,
      externalPaid: externalPaidOn(rows),
      walkInSale: true,
    });
    expect(body("NOT_DRAFT" as never, "PAID", f)).toMatchObject({
      message: MOVE_COUNTER_SALE_MESSAGE,
      nextStep: null,
      walkInSale: true,
      externalPayment: true,
    });
  });

  it("a PAID order-linked invoice with cash says the order still decides the move", () => {
    const rows = [{ method: "CASH", amount: 25, status: "PAID" }];
    const f = facts({ orderId: "o-1", livePayments: 1, externalPaid: externalPaidOn(rows) });
    expect(body("NOT_DRAFT" as never, "PAID", f)).toMatchObject({
      message: MOVE_PAID_REOPEN_ORDER_MESSAGE,
      orderLinked: true,
    });
  });

  it("a void invoice whose order has a live invoice points to it even while the order is still open", () => {
    const order = {
      status: "PENDING",
      otherLiveInvoices: 1,
      otherInvoice: { id: "inv-live", invoiceNumber: "INV-0042" },
    };
    const b = body("ORDER_LINKED" as never, "VOID", facts({ order: order as never }));
    expect(b).toMatchObject({
      detail: "OTHER_INVOICE",
      otherInvoice: { id: "inv-live", invoiceNumber: "INV-0042" },
    });
  });
});
