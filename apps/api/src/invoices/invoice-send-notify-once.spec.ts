jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({})),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { InvoicesService } from "./invoices.service";

/**
 * IF-1S.7 7a: the INVOICE_SENT notice is decided from the row the send's own transaction LOCKED (markSent says whether
 * THIS call issued the invoice), never from the read made before it. Two parallel sends both read DRAFT before the
 * lock; only the one that flipped it may tell the customer.
 */
function sendWith(issued: boolean) {
  const notifyEvent = jest.fn(async () => undefined);
  const self = {
    findOneOrThrow: jest.fn(async () => ({ id: "inv-1", status: "DRAFT", orderId: null })), // the stale pre-lock read
    assertOrderInvoiceUnlocked: jest.fn(async () => undefined),
    creditDeps: () => ({ prisma: { getTenantId: () => null } }),
    markSent: jest.fn(async () => ({
      updated: { id: "inv-1", status: "SENT", customerId: "c1", total: 5, dueDate: null },
      auto: { applied: 0, invoiceStatus: null },
      issuing: issued,
    })),
    prisma: { getTenantId: () => "t1" },
    gateway: { emitInvoiceUpdated: jest.fn() },
    messaging: { notifyEvent },
  };
  return {
    notifyEvent,
    run: () =>
      (InvoicesService.prototype.send as (...a: unknown[]) => Promise<unknown>).call(self, "inv-1"),
  };
}

describe("InvoicesService.send: the INVOICE_SENT notice is once-only", () => {
  it("tells the customer when this call flipped DRAFT -> SENT", async () => {
    const t = sendWith(true);
    await t.run();
    expect(t.notifyEvent).toHaveBeenCalledTimes(1);
  });

  it("stays silent when the locked row was already issued (the pre-lock read said DRAFT)", async () => {
    const t = sendWith(false);
    await t.run();
    expect(t.notifyEvent).not.toHaveBeenCalled();
  });
});
