import { describeDb } from "../common/testing/db-spec";
import { writeAuditEvent } from "../audit/audit-event";
import { readAuditHistory } from "../audit/audit-history-query";
import { issuedEditDbHarness } from "./testing/issued-edit-db-harness";

jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

/**
 * W-1949, real Postgres: the invoices list carries `movedFrom` for an invoice moved in (one batched audit read, tenant
 * scoped), and an invoice's History names both customers and who paid. Rows are written exactly as the mover writes them
 * (`writeAuditEvent`, action `invoice.customer-changed`). Throwaway `qa-w1949-*` tenants, acme-style dummy data.
 */
describeDb("W-1949: movedFrom on the invoices list and the move in History - real Postgres", () => {
  const h = issuedEditDbHarness("w1949", "invoice-moved-from.db.spec.ts");
  let prisma: (typeof h)["ctx"]["prisma"];
  beforeAll(() => {
    ({ prisma } = h.ctx);
  });

  const sys = { userId: null, impersonatedBy: null, via: "SYSTEM" as const };
  let n = 0;
  const otherCustomer = async (tenantId: string, name: string) => {
    n += 1;
    const user = await prisma.user.create({
      data: {
        email: `w1949-${n}-${tenantId}@example.invalid`,
        username: `w1949-${n}-${tenantId}`,
        role: "CUSTOMER",
        tenantId,
      },
    });
    return prisma.customer.create({
      data: { userId: user.id, businessName: name, contactName: "c", tenantId },
    });
  };
  /** Moves the invoice row and writes the audit row the way the mover does (ids only; paidBy / undoOf in extra). */
  const move = async (
    tenantId: string,
    invoiceId: string,
    from: string,
    to: string,
    extra?: Record<string, unknown>,
  ) => {
    await prisma.invoice.update({ where: { id: invoiceId }, data: { customerId: to } });
    await prisma.$transaction((tx) =>
      writeAuditEvent(tx, {
        tenantId,
        action: "invoice.customer-changed",
        entity: { type: "invoice", id: invoiceId },
        actor: sys,
        before: { customerId: from },
        after: { customerId: to },
        reason: "billed to the wrong account",
        ...(extra ? { extra } : {}),
        refs: [
          { type: "Customer", id: from },
          { type: "Customer", id: to },
        ],
      }),
    );
    await new Promise((r) => setTimeout(r, 5)); // distinct createdAt for the most-recent rule
  };
  const list = (tenantId: string, customerId: string) =>
    h.run(tenantId, () =>
      h.ctx.invoicesService.findAll(
        { customerId } as never,
        {
          sub: "u",
          role: "TENANT_ADMIN",
          tenantId,
        } as never,
      ),
    ) as Promise<{ data: Array<{ id: string; movedFrom?: unknown }> }>;

  it("W1: B's list shows the old customer on the moved-in invoice only, and the most recent from-customer", async () => {
    const s = await h.seed("w1", { status: "SENT" });
    const stay = await h.seed("w1-stay", { status: "SENT" });
    const a = await prisma.customer.findUniqueOrThrow({ where: { id: s.customerId } });
    const b = await otherCustomer(s.tenantId, "acme deli");
    const c = await otherCustomer(s.tenantId, "acme bakery");
    await move(s.tenantId, s.inv.id, a.id, b.id);
    expect((await list(s.tenantId, b.id)).data.find((r) => r.id === s.inv.id)?.movedFrom).toEqual({
      customerId: a.id,
      businessName: a.businessName,
    });
    // A's list: the invoice has left it.
    expect((await list(s.tenantId, a.id)).data.map((r) => r.id)).not.toContain(s.inv.id);
    // Moved again, B to C: C's row names B (the most recent from-customer).
    await move(s.tenantId, s.inv.id, b.id, c.id);
    expect((await list(s.tenantId, c.id)).data.find((r) => r.id === s.inv.id)?.movedFrom).toEqual({
      customerId: b.id,
      businessName: "acme deli",
    });
    // An invoice nobody moved carries null on the same read.
    const other = (await list(stay.tenantId, stay.customerId)).data.find(
      (r) => r.id === stay.inv.id,
    );
    expect(other?.movedFrom ?? null).toBeNull();
  });

  it("W2: an Undo (back to the starting customer) shows no label", async () => {
    const s = await h.seed("w2", { status: "SENT" });
    const a = await prisma.customer.findUniqueOrThrow({ where: { id: s.customerId } });
    const b = await otherCustomer(s.tenantId, "acme deli");
    await move(s.tenantId, s.inv.id, a.id, b.id, { paidBy: "NEW_CUSTOMER" });
    await move(s.tenantId, s.inv.id, b.id, a.id, { undoOf: "x" });
    const row = (await list(s.tenantId, a.id)).data.find((r) => r.id === s.inv.id);
    expect(row?.movedFrom ?? null).toBeNull();
  });

  it("W3: another tenant's move rows never label this tenant's invoice", async () => {
    const t1 = await h.seed("w3a", { status: "SENT" });
    const t2 = await h.seed("w3b", { status: "SENT" });
    const b = await otherCustomer(t1.tenantId, "acme deli");
    await prisma.invoice.update({ where: { id: t1.inv.id }, data: { customerId: b.id } });
    // A forged row in the OTHER tenant that names this invoice id.
    await prisma.$transaction((tx) =>
      writeAuditEvent(tx, {
        tenantId: t2.tenantId,
        action: "invoice.customer-changed",
        entity: { type: "invoice", id: t1.inv.id },
        actor: sys,
        before: { customerId: t2.customerId },
        after: { customerId: b.id },
        refs: [],
      }),
    );
    const row = (await list(t1.tenantId, b.id)).data.find((r) => r.id === t1.inv.id);
    expect(row?.movedFrom ?? null).toBeNull();
  });

  it("W4: the invoice's History names both customers, who paid and the reason", async () => {
    const s = await h.seed("w4", { status: "SENT" });
    const a = await prisma.customer.findUniqueOrThrow({ where: { id: s.customerId } });
    const b = await otherCustomer(s.tenantId, "acme deli");
    await move(s.tenantId, s.inv.id, a.id, b.id, { paidBy: "NEW_CUSTOMER" });
    const page = await readAuditHistory(prisma, {
      tenantId: s.tenantId,
      tenantContext: null,
      costVisible: true,
      entity: { type: "invoice", id: s.inv.id },
    });
    const e = page.entries.find((x) => x.action === "invoice.customer-changed");
    expect(e?.customerMove).toEqual({
      fromName: a.businessName,
      toName: "acme deli",
      paidByName: "acme deli",
      undo: false,
    });
    expect(e?.reason).toBe("billed to the wrong account");
  });
});
