/**
 * W-1797 (real Postgres): the office cancel of an order whose invoice is WRITTEN_OFF. Master: the invoice is voided
 * (revenue -100.00) while its 100.00 bad debt stays booked (a loss twice), stock goes back and the credit is handed
 * back as spendable. Now: the coded 409 (door order-cancel) before any write, and the credit-restore primitive refuses
 * on its own (the up-front guard is the shared predicate; this proves the backstop rolls back earlier writes).
 */
import { describeDb } from "../common/testing/db-spec";
import { buildWrittenOffWorld } from "../../test/written-off-db-harness";

describeDb("W-1797: office cancel of an order with a WRITTEN_OFF invoice", () => {
  let w: Awaited<ReturnType<typeof buildWrittenOffWorld>>;
  beforeAll(async () => {
    w = await buildWrittenOffWorld("order-cancel-written-off.db.spec.ts");
  });
  afterAll(async () => {
    await w?.cleanup();
  });
  const LOCKED = "INVOICE_WRITTEN_OFF_LOCKED";

  it("8. cancel refuses before any write: invoice WRITTEN_OFF, no stock movement, no audit row, order unchanged", async () => {
    const s = await w.seed("t8");
    const { order, invoice, product } = await s.invoiceWithOrder(107, 7, "SENT");
    await s.writeOff(invoice.id);
    const r = await s.refusal(
      s.run(() => w.orders.changeStatus(order.id, { status: "CANCELLED" } as any, s.jwt as any)),
    );
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({
      code: LOCKED,
      door: "order-cancel",
      invoiceNumber: invoice.invoiceNumber,
    });
    const after = {
      order: (await w.prisma.order.findUnique({ where: { id: order.id } }))?.status,
      invoice: (await w.prisma.invoice.findUnique({ where: { id: invoice.id } }))?.status,
      stock: Number(
        (await w.prisma.product.findUnique({ where: { id: product.id } }))?.currentStock,
      ),
      movements: await w.prisma.stockMovement.count({ where: { productId: product.id } }),
      audits: await w.prisma.auditLog.count({
        where: { tenantId: s.tenantId, entityId: order.id },
      }),
      events: await s.events(invoice.id),
    };
    expect(after).toEqual({
      order: "CONFIRMED",
      invoice: "WRITTEN_OFF",
      stock: 10,
      movements: 0,
      audits: 0,
      events: 107,
    });
  }, 60_000);

  it("9. the credit-restore guard alone refuses and rolls back every earlier write (up-front guard skipped)", async () => {
    const s = await w.seed("t9");
    const { order, invoice, product } = await s.invoiceWithOrder(107, 7, "PARTIAL");
    const note = await w.prisma.creditNote.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customer.id,
        creditNoteNumber: `CN-W1797-t9-${Date.now()}`,
        amount: 30,
        amountUsed: 30,
        status: "APPLIED",
      },
    });
    await s.pay(invoice.id, 30, "CREDIT_NOTE", { creditNoteId: note.id });
    await s.writeOff(invoice.id);
    const r = await s.refusal(
      s.run(() =>
        w.prisma.tenantTransaction(async (tx: any) => {
          // an earlier write of the cancel (stock back), then the credit release the cancel runs next
          await tx.stockMovement.create({
            data: { productId: product.id, type: "RETURN", quantity: 2 } as any,
          });
          await w.creditNotes.releaseOrderCreditsInTx(tx, order.id);
        }),
      ),
    );
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: LOCKED, door: "order-cancel" });
    expect({
      movements: await w.prisma.stockMovement.count({ where: { productId: product.id } }),
      amountUsed: Number(
        (await w.prisma.creditNote.findUnique({ where: { id: note.id } }))?.amountUsed,
      ),
      creditRows: await w.prisma.invoicePayment.count({
        where: { invoiceId: invoice.id, method: "CREDIT_NOTE" },
      }),
      invoice: (await w.prisma.invoice.findUnique({ where: { id: invoice.id } }))?.status,
    }).toEqual({ movements: 0, amountUsed: 30, creditRows: 1, invoice: "WRITTEN_OFF" });
  }, 60_000);

  // R-3011 / R-3012: a written-off invoice blanked the payment list the delete guard reads, so deleteOrder hard-deleted
  // recorded cash and put the stock back (10 to 12). It now refuses before any write, with the cancel's door.
  const afterDelete = async (orderId: string, productId: string, invoiceIds: string[]) => ({
    order: await w.prisma.order.count({ where: { id: orderId } }),
    stock: Number((await w.prisma.product.findUnique({ where: { id: productId } }))?.currentStock),
    payments: await w.prisma.invoicePayment.count({
      where: { invoiceId: { in: invoiceIds }, status: "PAID" },
    }),
  });

  it("17. deleteOrder on a legacy WRITTEN_OFF invoice (no events) with 40.00 CHECK: 409, payment kept, stock 10", async () => {
    const s = await w.seed("t17");
    const { order, invoice, product } = await s.invoiceWithOrder(100, 0, "WRITTEN_OFF");
    await s.pay(invoice.id, 40, "CHECK");
    const r = await s.refusal(s.run(() => w.orders.deleteOrder(order.id, s.jwt as any)));
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({
      code: LOCKED,
      door: "order-cancel",
      invoiceNumber: invoice.invoiceNumber,
    });
    expect(await afterDelete(order.id, product.id, [invoice.id])).toEqual({
      order: 1,
      stock: 10,
      payments: 1,
    });
  }, 60_000);

  it("17b. deleteOrder with a legacy WRITTEN_OFF invoice and a sibling PARTIAL invoice holding 50.00 CASH: 409, cash kept, stock 10", async () => {
    const s = await w.seed("t17b");
    const { order, invoice, product } = await s.invoiceWithOrder(100, 0, "WRITTEN_OFF");
    const sibling = await w.prisma.invoice.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customer.id,
        orderId: order.id,
        invoiceNumber: `INV-W1797-sib-${Date.now()}`,
        status: "PARTIAL",
        subtotal: 80,
        taxAmount: 0,
        total: 80,
      },
    });
    await s.pay(sibling.id, 50, "CASH");
    const r = await s.refusal(s.run(() => w.orders.deleteOrder(order.id, s.jwt as any)));
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: LOCKED, door: "order-cancel" });
    expect(await afterDelete(order.id, product.id, [invoice.id, sibling.id])).toEqual({
      order: 1,
      stock: 10,
      payments: 1,
    });
  }, 60_000);
});
