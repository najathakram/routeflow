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

  /** A raw audit row, written the way the app writes it (`invoice.revised` rows hold large line snapshots in meta). */
  const rawAudit = (
    tenantId: string,
    invoiceId: string,
    action: string,
    createdAt: Date,
    meta: object,
  ) =>
    prisma.auditLog.create({
      data: {
        tenantId,
        entityType: "invoice",
        entityId: invoiceId,
        action,
        createdAt,
        meta: meta as never,
      },
    });

  it("W5: B1, an unpaid Undo (no extra) shows no label and History reads it as moved back", async () => {
    const s = await h.seed("w5", { status: "DRAFT" });
    const a = await prisma.customer.findUniqueOrThrow({ where: { id: s.customerId } });
    const b = await otherCustomer(s.tenantId, "acme deli");
    await move(s.tenantId, s.inv.id, a.id, b.id);
    await move(s.tenantId, s.inv.id, b.id, a.id); // exactly the reverse, no undoOf
    const row = (await list(s.tenantId, a.id)).data.find((r) => r.id === s.inv.id);
    expect(row?.movedFrom ?? null).toBeNull();
    const page = await readAuditHistory(prisma, {
      tenantId: s.tenantId,
      tenantContext: null,
      costVisible: true,
      entity: { type: "invoice", id: s.inv.id },
    });
    const moves = page.entries.filter((x) => x.action === "invoice.customer-changed");
    expect(moves.map((m) => m.customerMove?.undo)).toEqual([true, false]); // newest first
  });

  it("W6: revisedAt is the latest revise row (a later move never counts), and another tenant's rows never leak", async () => {
    const s = await h.seed("w6", { status: "SENT" });
    const t2 = await h.seed("w6b", { status: "SENT" });
    const a = await prisma.customer.findUniqueOrThrow({ where: { id: s.customerId } });
    const b = await otherCustomer(s.tenantId, "acme deli");
    const old = new Date("2026-11-01T10:00:00Z");
    const newer = new Date("2026-11-02T10:00:00Z");
    const big = { lines: Array.from({ length: 50 }, (_v, i) => ({ id: `l${i}`, qty: i })) };
    await rawAudit(s.tenantId, s.inv.id, "invoice.revised", old, big);
    await rawAudit(s.tenantId, s.inv.id, "invoice.revised", newer, big);
    // The OTHER tenant forged a later revise row naming this invoice id: it must not show.
    await rawAudit(t2.tenantId, s.inv.id, "invoice.revised", new Date("2026-12-01T10:00:00Z"), big);
    await move(s.tenantId, s.inv.id, a.id, b.id); // a move created now, after both revise rows
    const row = (await list(s.tenantId, b.id)).data.find((r) => r.id === s.inv.id) as {
      revisedAt?: Date | string | null;
    };
    expect(new Date(row.revisedAt as string).toISOString()).toBe(newer.toISOString());
  });

  it("W7: a page of 200 invoices, each moved in once, labels every row from one audit read", async () => {
    const s = await h.seed("w7", { status: "SENT" });
    const a = await prisma.customer.findUniqueOrThrow({ where: { id: s.customerId } });
    const b = await otherCustomer(s.tenantId, "acme deli");
    const ids: string[] = [s.inv.id];
    for (let i = 1; i < 200; i += 1) {
      const copy = await prisma.invoice.create({
        data: {
          ...(await prisma.invoice.findUniqueOrThrow({ where: { id: s.inv.id } })),
          id: undefined,
          invoiceNumber: `W7-${i}`,
        } as never,
      });
      ids.push(copy.id);
    }
    await prisma.invoice.updateMany({ where: { id: { in: ids } }, data: { customerId: b.id } });
    for (const id of ids) {
      await rawAudit(s.tenantId, id, "invoice.customer-changed", new Date(), {
        v: 1,
        before: { customerId: a.id },
        after: { customerId: b.id },
      });
    }
    const out = await h.run(s.tenantId, () =>
      h.ctx.invoicesService.findAll(
        { customerId: b.id, limit: 200 } as never,
        { sub: "u", role: "TENANT_ADMIN", tenantId: s.tenantId } as never,
      ),
    );
    const rows = (out as { data: Array<{ movedFrom?: { customerId: string } | null }> }).data;
    expect(rows).toHaveLength(200);
    expect(rows.every((r) => r.movedFrom?.customerId === a.id)).toBe(true);
  });
});
