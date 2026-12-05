import { InvoiceStatus } from "@prisma/client";
import { bailOnWrittenOff, firstWrittenOff, writtenOffInvoiceOf } from "./written-off-rule";

/**
 * B1607 follow-up (r2-b MINOR on #4938, plan-w1504 ruling A): the in-place rebuild's written-off bail leaves a trace.
 * The trace is a warn log with ids only (the order and the invoice), never the invoice number, a name or an amount.
 */
describe("written-off-rule", () => {
  const dbWith = (rows: Array<{ id: string; status: string; invoiceNumber: string }>) => ({
    invoice: { findMany: jest.fn().mockResolvedValue(rows) },
  });
  const logger = () => ({ warn: jest.fn() });

  it("firstWrittenOff returns the first WRITTEN_OFF invoice in the caller's order", () => {
    const live = [
      { id: "a", status: InvoiceStatus.SENT },
      { id: "b", status: InvoiceStatus.WRITTEN_OFF },
      { id: "c", status: InvoiceStatus.WRITTEN_OFF },
    ];
    expect(firstWrittenOff(live)?.id).toBe("b");
    expect(firstWrittenOff([{ status: InvoiceStatus.PAID }])).toBeUndefined();
  });

  it("writtenOffInvoiceOf reads the order's non-VOID invoices id-ascending and returns the hit's id", async () => {
    const db = dbWith([{ id: "inv-9", status: InvoiceStatus.WRITTEN_OFF, invoiceNumber: "N-1" }]);
    const hit = await writtenOffInvoiceOf(db, "ord-1");
    expect(hit).toEqual({ id: "inv-9", status: InvoiceStatus.WRITTEN_OFF, invoiceNumber: "N-1" });
    const args = db.invoice.findMany.mock.calls[0][0];
    expect(args.where).toEqual({ orderId: "ord-1", status: { not: InvoiceStatus.VOID } });
    expect(args.select).toEqual({ id: true, status: true, invoiceNumber: true });
    expect(args.orderBy).toEqual({ id: "asc" });
  });

  it("bailOnWrittenOff: a written-off invoice logs once with both ids and returns true", async () => {
    const log = logger();
    const db = dbWith([
      { id: "inv-1", status: InvoiceStatus.SENT, invoiceNumber: "N-1" },
      { id: "inv-2", status: InvoiceStatus.WRITTEN_OFF, invoiceNumber: "N-2" },
    ]);
    await expect(bailOnWrittenOff(db, "ord-7", log)).resolves.toBe(true);
    expect(log.warn).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(log.warn.mock.calls[0]);
    expect(logged).toContain("B1607");
    expect(logged).toContain("ord-7");
    expect(logged).toContain("inv-2");
  });

  it("bailOnWrittenOff: the log carries no invoice number", async () => {
    const log = logger();
    const db = dbWith([
      { id: "inv-2", status: InvoiceStatus.WRITTEN_OFF, invoiceNumber: "INV-SECRET-42" },
    ]);
    await bailOnWrittenOff(db, "ord-7", log);
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain("INV-SECRET-42");
  });

  it("bailOnWrittenOff: no written-off invoice logs nothing and returns false", async () => {
    const log = logger();
    const db = dbWith([{ id: "inv-1", status: InvoiceStatus.PAID, invoiceNumber: "N-1" }]);
    await expect(bailOnWrittenOff(db, "ord-7", log)).resolves.toBe(false);
    await expect(bailOnWrittenOff(dbWith([]), "ord-7", log)).resolves.toBe(false);
    expect(log.warn).not.toHaveBeenCalled();
  });
});
