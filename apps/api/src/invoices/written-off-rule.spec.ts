import { InvoiceStatus } from "@prisma/client";
import { bailOnWrittenOff, firstWrittenOff, writtenOffInvoiceOf } from "./written-off-rule";

/**
 * B1607 follow-up (r2-b MINOR on #4938, plan-w1504 ruling A): the in-place rebuild's written-off bail leaves a trace.
 * The trace is a warn log with ids only (the order and the invoice), never the invoice number, a name or an amount.
 */
// The API never value-imports `@routeflow/types` (no-runtime-workspace-imports.spec.ts): its words are pinned to the web's here.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const shared = require("@routeflow/types/payment-refusal-copy") as {
  TAKE_BACK_WRITE_OFF_FIRST: string;
  writtenOffDoorCopy: (door: string, invoiceNumber: string) => string;
};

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

describe("W-1797: the door table and the refusal body", () => {
  const { readFileSync } = require("fs");
  const { join } = require("path");
  const {
    WRITTEN_OFF_DOORS,
    WRITTEN_OFF_DOOR_COPY,
    assertNotWrittenOff,
    writtenOffRefusal,
  } = require("./written-off-rule");

  it("18. every door has one sentence that names the invoice number and never says Reinstate, yet or return", () => {
    expect(WRITTEN_OFF_DOORS).toHaveLength(14);
    for (const door of WRITTEN_OFF_DOORS) {
      const sentence: string = WRITTEN_OFF_DOOR_COPY[door].sentence("INV-1042");
      expect(sentence).toContain("INV-1042");
      expect(sentence).not.toMatch(/reinstate/i);
      expect(sentence).not.toMatch(/yet/i);
      // "return" only as the noun the return-cancel door is about, never as an exit ("record a return")
      expect(sentence).not.toMatch(/record a return/i);
      // W-3625: every door names the way out; a void invoice has no write-off on it to take back
      expect(WRITTEN_OFF_DOOR_COPY[door].next).toBe(
        door === "unvoid" ? "" : shared.TAKE_BACK_WRITE_OFF_FIRST,
      );
      expect(writtenOffRefusal(door, "INV-1042").message).toBe(
        shared.writtenOffDoorCopy(door, "INV-1042"),
      );
    }
  });

  it("18. the CREDIT_NOTE refusal in payment-void-tx names no route", () => {
    const src = readFileSync(join(__dirname, "payment-void-tx.ts"), "utf8");
    expect(src).not.toMatch(/POST \/credit-notes/);
  });

  it("the refusal body is { code, message, door, invoiceNumber } and only WRITTEN_OFF refuses", () => {
    expect(writtenOffRefusal("bounce", "INV-7")).toEqual({
      code: "INVOICE_WRITTEN_OFF_LOCKED",
      message:
        "Invoice INV-7 was written off, so this check can't be marked bounced here. It stays recorded as received. To change that, take the write-off back on the invoice first.",
      door: "bounce",
      invoiceNumber: "INV-7",
    });
    expect(() => assertNotWrittenOff("PAID", "payment-void", "INV-7")).not.toThrow();
    expect(() => assertNotWrittenOff("WRITTEN_OFF", "payment-void", "INV-7")).toThrow();
  });
});
