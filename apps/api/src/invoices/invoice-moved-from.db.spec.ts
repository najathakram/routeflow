import { describeDb } from "../common/testing/db-spec";
import { writeAuditEvent } from "../audit/audit-event";
import { readAuditHistory } from "../audit/audit-history-query";
import { changedSinceSentNumbers, emailedByInvoice, readSendState } from "./invoice-send-state";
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

  it("W-3600 C5: the list and the one helper of the other screens agree on what was emailed", async () => {
    const s = await h.seed("w3600", { status: "SENT" });
    const other = await h.seed("w3600-other", { status: "SENT" });
    const read = async (sentAt: string | null) => {
      await prisma.invoice.update({
        where: { id: s.inv.id },
        data: { sentAt: sentAt && new Date(sentAt) },
      });
      const row = (await list(s.tenantId, s.customerId)).data.find((r) => r.id === s.inv.id);
      const ids = [s.inv.id, other.inv.id];
      const map = await emailedByInvoice(prisma as never, s.tenantId, ids);
      expect([...map.keys()]).toEqual([s.inv.id]); // never another business's invoice
      expect(map.get(s.inv.id)).toBe((row as { emailed?: boolean }).emailed);
      return map.get(s.inv.id);
    };
    expect(await read(null)).toBe(false);
    expect(await read("2026-10-01T12:00:00Z")).toBe(true);
    expect(await read("2026-12-28T12:00:00Z")).toBe(false);
    await prisma.auditLog.create({
      data: {
        tenantId: s.tenantId,
        action: "invoice.emailed",
        entityType: "invoice",
        entityId: s.inv.id,
      },
    });
    expect(await read("2026-12-28T12:00:00Z")).toBe(true);
  });

  const SENT_ON = new Date("2026-12-28T12:00:00Z");
  /** What the list and the other screens' helper say, with one delivery row on file and no History row. */
  const emailedWith = async (tag: string, row: object, owner?: string) => {
    const s = await h.seed(tag, { status: "SENT" });
    await prisma.invoice.update({ where: { id: s.inv.id }, data: { sentAt: SENT_ON } });
    await prisma.emailDelivery.create({
      data: {
        tenantId: owner ?? s.tenantId,
        kind: "INVOICE_SENT",
        toAddress: "ap@acme.test",
        entityType: "Invoice",
        entityId: s.inv.id,
        status: "SENT",
        ...row,
      },
    });
    const shown = (await list(s.tenantId, s.customerId)).data.find((r) => r.id === s.inv.id);
    const map = await emailedByInvoice(prisma as never, s.tenantId, [s.inv.id]);
    return [(shown as { emailed?: boolean }).emailed, map.get(s.inv.id)];
  };
  it("W-3651: both invoices of a hand-over show the email in History, once each", async () => {
    const s = await h.seed("w3651", { status: "SENT" });
    const { id: first, customerId } = s.inv;
    const twin = (n: string) =>
      prisma.invoice.create({
        data: {
          tenantId: s.tenantId,
          customerId,
          invoiceNumber: `${s.inv.invoiceNumber}-${n}`,
          status: "SENT",
          sentAt: SENT_ON,
          subtotal: 10,
          total: 10,
        } as never,
      });
    const [second, reminded, silent] = [await twin("1"), await twin("2"), await twin("3")];
    const tenantId = s.tenantId;
    const mail = { tenantId, toAddress: "ap@acme.test", entityType: "Invoice", status: "SENT" };
    const sent = { ...mail, kind: "INVOICE_SENT", providerMessageId: "m-1" };
    await prisma.emailDelivery.createMany({
      data: [
        { ...sent, entityId: first, refToken: `ref-${first}` },
        { ...sent, entityId: second.id },
        {
          ...mail,
          kind: "INVOICE_REMINDER",
          entityId: reminded.id,
          refToken: `ref-${reminded.id}`,
        },
        { ...mail, kind: "INVOICE_CC", entityId: silent.id },
        { ...mail, kind: "INVOICE_STAFF_COPY", entityId: silent.id },
        { ...sent, entityId: silent.id, status: "FAILED" },
      ] as never,
    });
    const own = (entityId: string, action: string, meta: object = {}) =>
      prisma.auditLog.create({
        data: { tenantId, action, entityType: "invoice", entityId, meta: meta as never },
      });
    await own(first, "invoice.emailed", { to: "ap@acme.test" });
    const read = (id: string, extra: object = {}, asked = tenantId) =>
      readAuditHistory(prisma as never, {
        tenantId: asked,
        tenantContext: null,
        costVisible: true,
        entity: { type: "invoice", id },
        ...extra,
      });
    const lines = async (id: string) =>
      (await read(id)).entries.map((e) => [e.action, e.label, e.after?.sentTo]);
    const line = ["invoice.emailed", "Invoice emailed", "ap@acme.test"];
    expect(await lines(first)).toEqual([line]);
    expect(await lines(second.id)).toEqual([line]);
    expect(await lines(reminded.id)).toEqual([
      ["invoice.emailed", "Payment reminder emailed", "ap@acme.test"],
    ]);
    expect(await lines(silent.id)).toEqual([]);
    const elsewhere = await h.seed("w3651-other", { status: "SENT" });
    expect((await read(second.id, {}, elsewhere.tenantId)).entries).toEqual([]);

    // "Email again" on the second one: its own line beside the hand-over's, across pages too
    await prisma.emailDelivery.create({
      data: { ...sent, entityId: second.id, refToken: `ref-${second.id}` } as never,
    });
    await own(second.id, "invoice.emailed", { to: "ap@acme.test" });
    expect(await lines(second.id)).toEqual([line, line]);
    const page = await read(second.id, { limit: 1 });
    const next = await read(second.id, { limit: 1, cursor: page.nextCursor! });
    expect(new Set([...page.entries, ...next.entries].map((e) => e.id)).size).toBe(2);
    expect(next.nextCursor).toBeNull();
  });

  /** What every word says of one invoice: the list, the helper, and the invoice page's state, address and date. */
  const wordsOf = async (tenantId: string, id: string) => {
    const inv = await prisma.invoice.findUniqueOrThrow({ where: { id } });
    const row = (await list(tenantId, inv.customerId)).data.find((r) => r.id === id);
    const db = { forTenant: () => prisma, getTenantId: () => tenantId };
    const state = await readSendState(db, { isEnabled: async () => false }, inv);
    const map = await emailedByInvoice(prisma as never, tenantId, [id]);
    expect((row as { emailed?: boolean }).emailed).toBe(map.get(id));
    return [map.get(id), state.state, state.lastSentTo, state.lastSentAt];
  };

  it("W-3650: only an email sent while the invoice was its present customer's counts", async () => {
    const s = await h.seed("w3650-moved", { status: "SENT" });
    const [tenantId, id, old] = [s.tenantId, s.inv.id, s.customerId];
    const fresh = await otherCustomer(tenantId, "acme new");
    const third = await otherCustomer(tenantId, "acme third");
    const email = async (to: string) => {
      const data = { tenantId, action: "invoice.emailed", entityType: "invoice", entityId: id };
      const meta = { to, fp: "v1:other" };
      return (await prisma.auditLog.create({ data: { ...data, meta } })).createdAt.toISOString();
    };
    const read = () => wordsOf(tenantId, id);
    const updatedCopy = () =>
      changedSinceSentNumbers({ forTenant: () => prisma, getTenantId: () => tenantId }, [id]);
    const none = [false, "never", null, null];

    const first = await email("old@acme.test");
    const toOld = [true, "changedSinceSent", "old@acme.test", first];
    expect(await read()).toEqual(toOld); // never moved: as before
    await move(tenantId, id, old, fresh.id);
    expect(await read()).toEqual(none);
    expect(await updatedCopy()).toEqual([]); // the first email to the new customer is no updated copy
    await move(tenantId, id, fresh.id, third.id);
    expect(await read()).toEqual(none);
    await move(tenantId, id, third.id, fresh.id);
    const second = await email("new@acme.test");
    expect(await read()).toEqual([true, "changedSinceSent", "new@acme.test", second]);
    await move(tenantId, id, fresh.id, old);
    expect(await read()).toEqual(toOld); // its own email and date, not the later one to acme new
    expect(await updatedCopy()).toEqual([s.inv.invoiceNumber]);
  });

  it("W-3650: a reminder, and a sent date from before emails were recorded, stay with their customer too", async () => {
    const s = await h.seed("w3650-old", { status: "PAID" });
    const [tenantId, id, old] = [s.tenantId, s.inv.id, s.customerId];
    const fresh = await otherCustomer(tenantId, "acme new");
    const sentAt = new Date("2026-10-01T12:00:00Z");
    await prisma.invoice.update({ where: { id }, data: { sentAt } }); // a paid invoice keeps it when it moves
    const day = sentAt.toISOString();
    expect(await wordsOf(tenantId, id)).toEqual([true, "sentBeforeTracking", null, day]);
    await move(tenantId, id, old, fresh.id);
    expect(await wordsOf(tenantId, id)).toEqual([false, "markedSentNotEmailed", null, day]);
    const reminder = await prisma.emailDelivery.create({
      data: {
        tenantId,
        kind: "INVOICE_REMINDER",
        toAddress: "new@acme.test",
        entityType: "Invoice",
        entityId: id,
        status: "SENT",
      },
    });
    const reminded = reminder.createdAt.toISOString();
    expect(await wordsOf(tenantId, id)).toEqual([
      true,
      "sentBeforeTracking",
      "new@acme.test",
      reminded,
    ]);
    await move(tenantId, id, fresh.id, old);
    expect(await wordsOf(tenantId, id)).toEqual([true, "sentBeforeTracking", null, day]);
  });

  it.each([
    ["E1 a hand-over's second invoice reads emailed", "e1", {}, true],
    ["E2 a delivered reminder reads emailed", "e2", { kind: "INVOICE_REMINDER" }, true],
    ["E5 the staff copy doesn't count", "e5a", { kind: "INVOICE_STAFF_COPY" }, false],
    ["E5 the CC row doesn't count", "e5b", { kind: "INVOICE_CC" }, false],
    [
      "E5 a statement doesn't count",
      "e5c",
      { kind: "CUSTOMER_STATEMENT", entityType: "Customer" },
      false,
    ],
    ["E5 a failed reminder doesn't", "e5d", { kind: "INVOICE_REMINDER", status: "FAILED" }, false],
    ["E5 a held send doesn't count", "e5e", { status: "QUEUED" }, false],
  ])("W-3600 %s", async (_name, tag, row, expected) => {
    expect(await emailedWith(tag, row)).toEqual([expected, expected]);
  });
  it("W-3600 E7 another business's delivery row doesn't count", async () => {
    const other = await h.seed("e7-other", { status: "SENT" });
    expect(await emailedWith("e7", {}, other.tenantId)).toEqual([false, false]);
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

  // ---- Variation map V1-V8 (lead ruling): walk each invoice's moves oldest to newest; a move is a RETURN when it carries
  // undoOf, or when it exactly reverses the previous move AND that previous move was not itself a return. ----
  type Step = [from: "a" | "b" | "c", to: "a" | "b" | "c", extra?: Record<string, unknown>];
  const history = async (tenantId: string, invoiceId: string, limit?: number, cursor?: string) =>
    readAuditHistory(prisma, {
      tenantId,
      tenantContext: null,
      costVisible: true,
      entity: { type: "invoice", id: invoiceId },
      ...(limit ? { limit } : {}),
      ...(cursor ? { cursor } : {}),
    });
  /** Seeds one invoice, runs the steps (a = the seeded customer), returns its label on the final customer's list and the
   *  History's return flags oldest to newest. */
  const scenario = async (tag: string, steps: Step[]) => {
    const s = await h.seed(tag, { status: "DRAFT" });
    const cust = {
      a: await prisma.customer.findUniqueOrThrow({ where: { id: s.customerId } }),
      b: await otherCustomer(s.tenantId, "acme deli"),
      c: await otherCustomer(s.tenantId, "acme bakery"),
    };
    for (const [from, to, extra] of steps)
      await move(s.tenantId, s.inv.id, cust[from].id, cust[to].id, extra);
    const last = steps[steps.length - 1][1];
    const row = (await list(s.tenantId, cust[last].id)).data.find((r) => r.id === s.inv.id);
    const page = await history(s.tenantId, s.inv.id, 50);
    const flags = page.entries
      .filter((x) => x.action === "invoice.customer-changed")
      .map((m) => m.customerMove?.undo)
      .reverse();
    return { s, cust, label: row?.movedFrom ?? null, flags, page };
  };
  const from = (c: { id: string; businessName: string }) => ({
    customerId: c.id,
    businessName: c.businessName,
  });

  it("V1: A to B shows 'Moved from A' in the list and History reads a move", async () => {
    const r = await scenario("v1", [["a", "b"]]);
    expect(r.label).toEqual(from(r.cust.a));
    expect(r.flags).toEqual([false]);
  });

  it("V2: A to B, then Undo (undoOf): no label", async () => {
    const r = await scenario("v2", [
      ["a", "b", { paidBy: "NEW_CUSTOMER" }],
      ["b", "a", { undoOf: "x" }],
    ]);
    expect(r.label).toBeNull();
    expect(r.flags).toEqual([false, true]);
  });

  it("V3: A to B to A to B, unpaid, no undoOf: 'Moved from A'", async () => {
    const r = await scenario("v3", [
      ["a", "b"],
      ["b", "a"],
      ["a", "b"],
    ]);
    expect(r.label).toEqual(from(r.cust.a));
    expect(r.flags).toEqual([false, true, false]);
  });

  it("V4: A to B to A (undoOf) to B: 'Moved from A'", async () => {
    const r = await scenario("v4", [
      ["a", "b", { paidBy: "NEW_CUSTOMER" }],
      ["b", "a", { undoOf: "x" }],
      ["a", "b", { paidBy: "NEW_CUSTOMER" }],
    ]);
    expect(r.label).toEqual(from(r.cust.a));
    expect(r.flags).toEqual([false, true, false]);
  });

  it("V5: A to B to A to B to A: no label", async () => {
    const r = await scenario("v5", [
      ["a", "b"],
      ["b", "a"],
      ["a", "b"],
      ["b", "a"],
    ]);
    expect(r.label).toBeNull();
    expect(r.flags).toEqual([false, true, false, true]);
  });

  it("V6: A to B to C: 'Moved from B'", async () => {
    const r = await scenario("v6", [
      ["a", "b"],
      ["b", "c"],
    ]);
    expect(r.label).toEqual(from(r.cust.b));
    expect(r.flags).toEqual([false, false]);
  });

  it("V7: another tenant's move rows (newer and older) never change the label or History's walk", async () => {
    const t1 = await h.seed("v7a", { status: "DRAFT" });
    const t2 = await h.seed("v7b", { status: "DRAFT" });
    const a = await prisma.customer.findUniqueOrThrow({ where: { id: t1.customerId } });
    const b = await otherCustomer(t1.tenantId, "acme deli");
    const forged = (at: Date, fromId: string, toId: string) =>
      rawAudit(t2.tenantId, t1.inv.id, "invoice.customer-changed", at, {
        v: 1,
        before: { customerId: fromId },
        after: { customerId: toId },
      });
    await forged(new Date("2020-01-01T00:00:00Z"), b.id, a.id); // older, the exact reverse of t1's real move
    await move(t1.tenantId, t1.inv.id, a.id, b.id); // t1's real move, A to B
    await forged(new Date("2099-01-01T00:00:00Z"), b.id, a.id); // newer, the exact reverse of it
    const row = (await list(t1.tenantId, b.id)).data.find((r) => r.id === t1.inv.id);
    expect(row?.movedFrom).toEqual(from(a));
    const page = await history(t1.tenantId, t1.inv.id, 50);
    const moves = page.entries.filter((x) => x.action === "invoice.customer-changed");
    expect(moves.map((m) => m.customerMove?.undo)).toEqual([false]);
  });

  it("V8: History walks the whole chain, so every page reads the same flags as the list's walk", async () => {
    const steps: Step[] = [
      ["a", "b"],
      ["b", "a"],
      ["a", "b"],
      ["b", "c"],
    ];
    const r = await scenario("v8", steps);
    expect(r.label).toEqual(from(r.cust.b));
    const seen: Array<boolean | undefined> = [];
    let cursor: string | undefined;
    do {
      const p = await history(r.s.tenantId, r.s.inv.id, 1, cursor); // one row per page
      for (const e of p.entries)
        if (e.action === "invoice.customer-changed") seen.push(e.customerMove?.undo);
      cursor = p.nextCursor ?? undefined;
    } while (cursor);
    expect(seen.reverse()).toEqual([false, true, false, false]);
    expect(r.flags).toEqual([false, true, false, false]);
  });
});
