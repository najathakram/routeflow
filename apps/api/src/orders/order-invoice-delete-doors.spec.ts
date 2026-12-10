// The harness FIRST: it jest.mock()s modules that orders.service also imports.
import { buildOrdersService, operatorPayload } from "./testing/orders-service-harness";
import * as fs from "fs";
import * as path from "path";

/**
 * REG-ROW259 (#2848): the order service has two places that delete an Invoice row, and both used to
 * skip `unlinkSourcedCredits`, so a credit note the deleted invoice sourced kept a dangling link and
 * no SOURCE_DELETED marker. Door 1 is deleteOrder's invoice loop (proved by behaviour); door 2 is the
 * merge-loser draft delete in forceConsolidateCustomer (proved by source, since a merge needs a
 * whole live order graph - the real-Postgres case is order-delete-credit-unlink.db.spec.ts).
 */
describe("REG-ROW259: deleteOrder unlinks the credit notes its invoices sourced", () => {
  it("REG-ROW259: writes a SOURCE_DELETED row and nulls the note's invoiceId BEFORE deleting the invoice", async () => {
    const h = await buildOrdersService();
    const { prisma, service } = h;
    const order = {
      id: "ord-1",
      customerId: "cust-1",
      orderNumber: "ORD-1",
      status: "DELIVERED",
      invoices: [{ id: "inv-1" }],
      transaction: null,
    };
    prisma.order.findUnique.mockResolvedValue(order as never);
    prisma.order.findFirst.mockResolvedValue(order as never);
    prisma.invoice.findUnique.mockResolvedValue({ invoiceNumber: "INV-7" } as never);
    // A fully spent note this invoice sourced: closed, so it does not block the delete.
    prisma.creditNote.findMany.mockResolvedValue([
      { id: "cn-1", invoiceId: "inv-1", amount: 50, amountUsed: 50, status: "APPLIED" },
    ] as never);

    await service.deleteOrder("ord-1", operatorPayload as never);

    expect(prisma.auditLog.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          action: "SOURCE_DELETED",
          entityType: "CreditNote",
          entityId: "cn-1",
          meta: { invoiceId: "inv-1", invoiceNumber: "INV-7" },
        }),
      ],
    });
    expect(prisma.creditNote.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["cn-1"] } },
      data: { invoiceId: null },
    });
    expect(prisma.invoice.delete).toHaveBeenCalledWith({ where: { id: "inv-1" } });
    expect(prisma.creditNote.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      prisma.invoice.delete.mock.invocationCallOrder[0],
    );
  });
});

describe("REG-ROW259: orders.service.ts and order-merge-fold.ts have no bare invoice delete", () => {
  // SA-1162: the merge-loser draft delete moved to order-merge-fold.ts; the absence reads BOTH files, or it would pass
  // vacuously for the file the door now lives in.
  const src = fs.readFileSync(path.join(__dirname, "orders.service.ts"), "utf8");
  // W-1503 K0: deleteOrder's invoice teardown (and its one deleteOrderInvoice call) moved verbatim here
  const teardown = fs.readFileSync(path.join(__dirname, "order-delete-invoices.ts"), "utf8");
  const fold = fs.readFileSync(path.join(__dirname, "order-merge-fold.ts"), "utf8");

  it("REG-ROW259: neither door calls tx.invoice.delete directly; both call deleteOrderInvoice (one per file)", () => {
    expect(src).not.toMatch(/\.invoice\s*\.\s*delete(?:Many)?\s*\(/);
    expect(fold).not.toMatch(/\.invoice\s*\.\s*delete(?:Many)?\s*\(/);
    expect(teardown).not.toMatch(/\.invoice\s*\.\s*delete(?:Many)?\s*\(/);
    expect(src.match(/deleteOrderInvoice\(/g) ?? []).toHaveLength(0);
    expect(teardown.match(/deleteOrderInvoice\(/g) ?? []).toHaveLength(1);
    expect(fold.match(/deleteOrderInvoice\(/g) ?? []).toHaveLength(1);
  });

  it("REG-ROW259: the merge-loser draft delete is inside forceConsolidateCustomerImpl", () => {
    const start = fold.indexOf("export async function forceConsolidateCustomerImpl(");
    const end = fold.indexOf("\n}\n", start);
    expect(start).toBeGreaterThan(0);
    expect(fold.slice(start, end)).toContain("deleteOrderInvoice(tx, loserDraft.id,");
  });

  it("REG-ROW259: deleteOrderInvoice has exactly two non-spec call sites (a new door must be seen and classified)", () => {
    const SRC = path.join(__dirname, "..");
    const sites: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.ts$/.test(e.name) && !/\.spec\.ts$/.test(e.name)) {
          if (e.name === "order-invoice-delete.ts") continue; // the definition
          const code = fs
            .readFileSync(p, "utf8")
            .replace(/\/\*[\s\S]*?\*\//g, "")
            .replace(/\/\/.*$/gm, "");
          const n = (code.match(/\bdeleteOrderInvoice\(/g) ?? []).length;
          for (let i = 0; i < n; i++) sites.push(path.relative(SRC, p).split(path.sep).join("/"));
        }
      }
    };
    walk(SRC);
    expect(sites).toEqual(["orders/order-delete-invoices.ts", "orders/order-merge-fold.ts"]); // SA-1162: the merge door moved; W-1503 K0: the order-delete door moved
  });
});
