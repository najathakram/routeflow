/**
 * W-3530, the staff's private note on an invoice, on a real Postgres: who gets it, that saving it moves nothing else on
 * the invoice (`updatedAt` is the edit token), and that two people never lose each other's words unseen.
 * Collected only by `jest.db.config.js`. Every tenant is a throwaway `qa-w3530-...` slug (`issuedEditDbHarness`).
 */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { describeDb } from "../common/testing/db-spec";
import { saveInvoiceStaffNote } from "./invoice-staff-note";
import { invoiceFingerprintOf } from "./invoice-send-state";
import { issuedEditDbHarness, type IssuedEditSeed as S } from "./testing/issued-edit-db-harness";

const NOTE = "ACME-SECRET-NOTE";

describeDb("the private invoice note, real Postgres (W-3530)", () => {
  const h = issuedEditDbHarness("w3530", "invoice-staff-note.db.spec.ts");
  const { seed, run, snapshot, token } = h;
  const db = () => h.ctx.prisma;

  const saveNote = (s: S, note: string, expected: string | null = null, tenantId = s.tenantId) =>
    run(tenantId, () =>
      saveInvoiceStaffNote(db(), s.inv.id, { note, expected }, s.actor("OPERATOR")),
    );
  const stored = async (s: S) =>
    (await db().invoice.findUniqueOrThrow({ where: { id: s.inv.id }, select: { staffNote: true } }))
      .staffNote;
  const noteRows = (s: S) =>
    db().auditLog.findMany({
      where: { entityId: s.inv.id, action: "invoice.note-changed" },
      orderBy: { createdAt: "asc" },
    });
  const list = (s: S, user: unknown) =>
    run(s.tenantId, () =>
      h.ctx.invoicesService.findAll({ customerId: s.customerId } as never, user as never),
    );
  const one = (s: S, user?: unknown) =>
    run(s.tenantId, () => h.ctx.invoicesService.findOne(s.inv.id, user as never));

  it("staff get the note on the invoice and in the list; nobody else gets it anywhere", async () => {
    const s = await seed("readers");
    await saveNote(s, NOTE);

    for (const role of ["OPERATOR", "TENANT_ADMIN"]) {
      expect(((await one(s, s.actor(role))) as { staffNote?: string }).staffNote).toBe(NOTE);
      const rows = (await list(s, s.actor(role))).data as Array<{ staffNote?: string }>;
      expect(rows.map((r) => r.staffNote)).toEqual([NOTE]);
    }
    // the seed's user owns the customer, so the CUSTOMER reads are its own invoice
    const buyer = { ...s.actor("OPERATOR"), type: "BUYER" };
    const answers: Record<string, unknown> = {
      "driver, one": await one(s, s.actor("DRIVER")),
      "customer, one": await one(s, s.actor("CUSTOMER")),
      "customer, list": await list(s, s.actor("CUSTOMER")),
      "no caller, one": await one(s),
      "no caller, list": await list(s, undefined),
      "portal, one": await one(s, buyer),
      "portal, list": await list(s, buyer),
    };
    for (const [door, answer] of Object.entries(answers)) {
      const text = JSON.stringify(answer);
      expect({ door, found: text.includes(s.inv.id) }).toEqual({ door, found: true });
      expect({ door, leaks: /staffNote|ACME-SECRET-NOTE/.test(text) }).toEqual({
        door,
        leaks: false,
      });
    }
  });

  it("no read that does not name the note carries it: plain, nested, in a transaction, or a write's answer", async () => {
    const s = await seed("omit", { withOrder: true });
    await saveNote(s, NOTE);
    const where = { id: s.inv.id };
    const reads = await run(s.tenantId, async () => [
      await db().invoice.findUnique({ where, include: { items: true, payments: true } }), // PDF, email, reminder
      await db().forTenant().invoice.findMany({ where }), // statement, receipts
      await db().order.findFirst({ where: { id: s.orderId! }, include: { invoices: true } }), // packing slip, orders
      await db().customer.findFirst({ where: { id: s.customerId }, include: { invoices: true } }),
      await db().tenantTransaction((tx) =>
        tx.invoice.update({ where, data: { subject: "Acme" }, include: { customer: true } }),
      ),
    ]);
    for (const r of reads) {
      expect(JSON.stringify(r)).toContain(s.inv.id);
      expect(JSON.stringify(r)).not.toMatch(/staffNote|ACME-SECRET-NOTE/);
    }
  });

  it("a duplicate starts with no note", async () => {
    const s = await seed("copy");
    await saveNote(s, NOTE);
    const copy = (await run(s.tenantId, () =>
      h.ctx.invoicesService.duplicate(s.inv.id, s.actor("OPERATOR")),
    )) as { id: string };
    expect(copy.id).not.toBe(s.inv.id);
    const row = await db().invoice.findUniqueOrThrow({
      where: { id: copy.id },
      select: { staffNote: true },
    });
    expect(row.staffNote).toBeNull();
  });

  it.each(["DRAFT", "SENT", "PAID", "VOID"])(
    "%s: the note saves and nothing else on the invoice moves",
    async (status) => {
      const s = await seed(`keep-${status.toLowerCase()}`, { status });
      const print = () =>
        run(s.tenantId, () => invoiceFingerprintOf(db(), undefined, s.inv.id, "final"));
      const before = { row: await snapshot(s.inv.id), print: await print() };
      expect(before.row).toContain("updatedAt");

      expect(await saveNote(s, NOTE)).toEqual({ id: s.inv.id, staffNote: NOTE });

      expect(await stored(s)).toBe(NOTE);
      expect({ row: await snapshot(s.inv.id), print: await print() }).toEqual(before);
    },
  );

  it("an edit form opened before the note was saved still saves", async () => {
    const s = await seed("open-form");
    const expectedUpdatedAt = await token(s.inv.id);
    await saveNote(s, NOTE);
    await h.save(s, { expectedUpdatedAt, notes: "Thank you" }, "TENANT_ADMIN", false);
    expect(await stored(s)).toBe(NOTE);
  });

  it("two people: the second is shown the first one's text, and saves over it only knowingly", async () => {
    const s = await seed("two");
    await saveNote(s, "Pat: call first");
    await expect(saveNote(s, "Sam: paid cash")).rejects.toMatchObject({
      status: 409,
      response: { code: "INVOICE_NOTE_CHANGED", note: "Pat: call first" },
    });
    expect(await stored(s)).toBe("Pat: call first");
    await saveNote(s, "Sam: paid cash", "Pat: call first");
    expect(await stored(s)).toBe("Sam: paid cash");
  });

  it("both at the same moment: one saves, the other gets the 409", async () => {
    const s = await seed("race");
    const done = await Promise.allSettled([saveNote(s, "one"), saveNote(s, "two")]);
    expect(done.map((d) => d.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await noteRows(s)).toHaveLength(1);
  });

  it("the history says who changed the note, never what it says; the same text again adds no row", async () => {
    const s = await seed("history");
    await saveNote(s, NOTE);
    await saveNote(s, NOTE, NOTE);
    await saveNote(s, NOTE); // a second tab that never saw it, same words
    await saveNote(s, `${NOTE} 2`, NOTE);
    await saveNote(s, "", `${NOTE} 2`);
    expect(await stored(s)).toBeNull();
    const rows = await noteRows(s);
    const sides = rows.map((r) => {
      const m = r.meta as { before: object; after: object };
      return [m.before, m.after];
    });
    expect(sides).toEqual([
      [{ privateNote: false }, { privateNote: true }],
      [{ privateNote: true }, { privateNote: true }],
      [{ privateNote: true }, { privateNote: false }],
    ]);
    expect(rows[0].userId).toBe(s.actor("OPERATOR").sub);
    expect(JSON.stringify(rows)).not.toContain(NOTE);
    expect(
      await db().auditLog.count({ where: { tenantId: s.tenantId, action: "invoice.revised" } }),
    ).toBe(0);
  });

  it("a platform admin working directly is support in the history, never the business's own staff", async () => {
    const s = await seed("support");
    const admin = s.actor("SUPER_ADMIN");
    await run(s.tenantId, () =>
      saveInvoiceStaffNote(db(), s.inv.id, { note: NOTE, expected: null }, admin),
    );
    const [row] = await noteRows(s);
    expect([row.userId, row.impersonatedBy]).toEqual([null, admin.sub]);
  });

  it("another business's invoice is not found and not written", async () => {
    const mine = await seed("mine");
    const theirs = await seed("theirs");
    await expect(saveNote(theirs, NOTE, null, mine.tenantId)).rejects.toMatchObject({
      status: 404,
    });
    expect(await stored(theirs)).toBeNull();
    expect(await db().auditLog.count({ where: { tenantId: mine.tenantId } })).toBe(0);
  });
});
