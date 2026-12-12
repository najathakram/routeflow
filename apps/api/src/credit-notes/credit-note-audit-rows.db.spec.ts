/**
 * W-1504 PR-3b (R6; spec T11-T13; brief §5 cancel, sourced void and cap), real Postgres: each credit-note money event
 * leaves ONE `credit-note.*` row on the note, before/after `{status, amount, amountUsed, remaining}`, in the writer's
 * transaction. Throwaway `qa-pr3cn-*` tenants (assertTestTenant), deleted in afterAll. Dummy data only.
 */
import { randomUUID } from "crypto";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { Logger } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { CreditNotesService } from "./credit-notes.service";
import { InvoicesService } from "../invoices/invoices.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

describeDb("W-1504 PR-3b: credit-note audit rows (real Postgres)", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let creditNotes: CreditNotesService;
  let invoices: InvoicesService;
  const tenantIds: string[] = [];
  let seq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    // invoice-void-audit.db.spec.ts's pattern: the real prisma, every other collaborator a no-op.
    const anyMethod = new Proxy(
      {},
      { get: (_t, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : jest.fn()) },
    );
    creditNotes = new CreditNotesService(
      prisma,
      anyMethod as any,
      anyMethod as any,
      { syncInvoiceCommissionSafe: async () => undefined } as any,
      anyMethod as any,
    );
    invoices = Object.assign(Object.create(InvoicesService.prototype), {
      prisma,
      creditNotes,
      ledger: anyMethod,
      gateway: anyMethod,
      commissionEngine: anyMethod,
      sellingRestrictions: anyMethod,
      logger: new Logger("pr3cn-invoices"),
    });
  });

  afterAll(async () => {
    const swallow = () => undefined;
    for (const tenantId of tenantIds) {
      const where = { where: { tenantId } };
      await prisma.creditNoteApplyBlock.deleteMany(where).catch(swallow);
      await prisma.invoicePayment.deleteMany(where).catch(swallow);
      await prisma.creditNote.deleteMany(where).catch(swallow);
      await prisma.invoice.deleteMany(where).catch(swallow);
      await prisma.customer.deleteMany(where).catch(swallow);
      await prisma.auditLog.deleteMany(where).catch(swallow);
      await prisma.user.deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma?.$disconnect();
  });

  /** A tenant, a customer and one SENT $100.00 invoice. */
  async function seed(label: string) {
    seq += 1;
    const slug = assertTestTenant(
      `qa-pr3cn-${RUN}-${seq}-${label}`,
      "credit-note-audit-rows.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: `pr3cn ${slug}` } });
    tenantIds.push(tenant.id);
    const tenantId = tenant.id;
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "TENANT_ADMIN", tenantId },
    });
    const customer = await prisma.customer.create({
      data: { userId: user.id, businessName: `c ${label}`, contactName: `c ${label}`, tenantId },
    });
    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: customer.id,
        invoiceNumber: `INV-PR3CN-${RUN}-${seq}`,
        status: "SENT",
        subtotal: 100,
        taxAmount: 0,
        total: 100,
      },
    });
    const jwt = {
      sub: user.id,
      username: slug,
      role: "TENANT_ADMIN" as any,
      status: "ACTIVE" as any,
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    };
    return { tenantId, customerId: customer.id as string, invoiceId: invoice.id as string, jwt };
  }
  type Seed = Awaited<ReturnType<typeof seed>>;

  /** T11's mint: a $50.00 note through the one create writer, insertCreditNoteInTx. */
  const mint = (s: Seed, extra: { invoiceId?: string } = {}) =>
    tenantCtx.run(s.tenantId, () =>
      prisma.tenantTransaction((tx) =>
        creditNotes.insertCreditNoteInTx(
          tx,
          {
            creditNoteNumber: `CN-PR3CN-${RUN}-${seq}-${extra.invoiceId ? "s" : "w"}`,
            customerId: s.customerId,
            invoiceId: extra.invoiceId ?? null,
            amount: 50,
            expiresAt: null,
          },
          [],
          s.tenantId,
          null,
          // @ts-ignore -- the refs argument is new with PR-3b; on the base the call has none (red run)
          extra.invoiceId ? [{ type: "Invoice", id: extra.invoiceId }] : [],
        ),
      ),
    ) as Promise<{ id: string }>;

  /** The note's own rows, oldest first: stored action, before, after, refs (as `Type:id`), extra. */
  const rows = async (noteId: string) =>
    (
      await prisma.auditLog.findMany({
        where: { entityType: "CreditNote", entityId: noteId },
        orderBy: { createdAt: "asc" },
      })
    ).map((r: any) => ({
      action: r.action,
      before: r.meta?.before ?? null,
      after: r.meta?.after ?? null,
      refs: (r.meta?.refs ?? []).map((x: any) => `${x.type}:${x.id}`),
      ...(r.meta?.extra ? { extra: r.meta.extra } : {}),
    }));
  const fig = (status: string, amountUsed: number, amount = 50) => ({
    status,
    amount,
    amountUsed,
    remaining: amount - amountUsed,
  });
  const paymentOf = (invoiceId: string) =>
    prisma.invoicePayment.findFirstOrThrow({ where: { invoiceId, method: "CREDIT_NOTE" as any } });

  it("T11 / T12 / T13: create 50, apply 20 (remaining 50 -> 30), unapply (30 -> 50): one row each, on the note", async () => {
    const s = await seed("t11");
    const note = await mint(s);
    await tenantCtx.run(s.tenantId, () =>
      creditNotes.applyToInvoice(note.id, s.invoiceId, TEST_RECORDER, 20),
    );
    const ip = await paymentOf(s.invoiceId);
    await tenantCtx.run(s.tenantId, () => creditNotes.unapplyFromInvoice(note.id, s.invoiceId));
    expect(await rows(note.id)).toEqual([
      { action: "credit-note.created", before: null, after: fig("ISSUED", 0), refs: [] },
      {
        action: "credit-note.applied",
        before: fig("ISSUED", 0),
        after: fig("ISSUED", 20),
        refs: [`Invoice:${s.invoiceId}`, `InvoicePayment:${ip.id}`],
      },
      {
        action: "credit-note.unapplied",
        before: fig("ISSUED", 20),
        after: fig("ISSUED", 0),
        refs: [`Invoice:${s.invoiceId}`, `InvoicePayment:${ip.id}`],
        extra: { cause: "unapply" },
      },
    ]);
  });

  it("cancel (standalone, applied 20): ONE credit-note.cancelled row, its own restore folded in (no unapplied row)", async () => {
    const s = await seed("cancel");
    const note = await mint(s);
    await tenantCtx.run(s.tenantId, () =>
      creditNotes.applyToInvoice(note.id, s.invoiceId, TEST_RECORDER, 20),
    );
    const ip = await paymentOf(s.invoiceId);
    await tenantCtx.run(s.tenantId, () =>
      prisma.tenantTransaction((tx) => creditNotes.cancelStandaloneInTx(tx, note.id)),
    );
    expect((await rows(note.id)).slice(2)).toEqual([
      {
        action: "credit-note.cancelled",
        before: fig("ISSUED", 20),
        after: fig("VOID", 0),
        refs: [`InvoicePayment:${ip.id}`],
      },
    ]);
  });

  it("invoice void: its unused sourced note is credit-note.voided (cause invoice-void); a used one is credit-note.capped, never 'voided'", async () => {
    const s = await seed("srcvoid");
    const unused = await mint(s, { invoiceId: s.invoiceId });
    seq += 1;
    const used = await mint(s, { invoiceId: s.invoiceId });
    await prisma.creditNote.update({ where: { id: used.id }, data: { amountUsed: 20 } });
    await tenantCtx.run(s.tenantId, () => invoices.voidInvoice(s.invoiceId, s.jwt as any));
    expect((await rows(unused.id)).slice(1)).toEqual([
      {
        action: "VOIDED",
        before: fig("ISSUED", 0),
        after: fig("VOID", 0),
        refs: [`Invoice:${s.invoiceId}`],
        extra: { cause: "invoice-void" },
      },
    ]);
    expect((await rows(used.id)).slice(1)).toEqual([
      {
        action: "credit-note.capped",
        before: fig("ISSUED", 20),
        after: fig("APPLIED", 20, 20),
        refs: [`Invoice:${s.invoiceId}`],
        extra: { cause: "invoice-void" },
      },
    ]);
  });

  it("void with reversal (PR-3c): ONE VOIDED v1 row, its restore folded in (no unapplied row), actor and reason kept", async () => {
    const s = await seed("vwr");
    const note = await mint(s);
    await tenantCtx.run(s.tenantId, () =>
      creditNotes.applyToInvoice(note.id, s.invoiceId, TEST_RECORDER, 20),
    );
    const ip = await paymentOf(s.invoiceId);
    await tenantCtx.run(s.tenantId, () =>
      prisma.tenantTransaction((tx) =>
        creditNotes.voidWithReversalInTx(tx, note.id, s.jwt.sub, null, "Raised in error"),
      ),
    );
    expect((await rows(note.id)).slice(2)).toEqual([
      {
        action: "VOIDED",
        before: fig("ISSUED", 20),
        after: fig("VOID", 0),
        refs: [`Invoice:${s.invoiceId}`, `InvoicePayment:${ip.id}`],
        extra: { reversed: [expect.objectContaining({ invoiceId: s.invoiceId, amount: 20 })] },
      },
    ]);
    const [row] = await prisma.auditLog.findMany({
      where: { entityType: "CreditNote", entityId: note.id, action: "VOIDED" },
    });
    expect(row.userId).toBe(s.jwt.sub);
    expect(row.meta).toMatchObject({ v: 1, reason: "Raised in error" });
  });

  it("edit (PR-3c): one EDITED v1 row, before and after are exactly the fields that changed", async () => {
    const s = await seed("edit");
    const note = await mint(s);
    await tenantCtx.run(s.tenantId, () =>
      creditNotes.updateCreditNote(note.id, { reason: "Damaged in transit" }, s.jwt.sub),
    );
    expect((await rows(note.id)).slice(1)).toEqual([
      {
        action: "EDITED",
        before: { reason: null },
        after: { reason: "Damaged in transit" },
        refs: [],
      },
    ]);
    const [row] = await prisma.auditLog.findMany({
      where: { entityType: "CreditNote", entityId: note.id, action: "EDITED" },
    });
    expect(row.userId).toBe(s.jwt.sub);
    expect((row.meta as any).v).toBe(1);
  });

  it("invoice void with an applied note (R-1475 LOW-3): the note's unapplied row (cause invoice-void) beside the invoice's invoice.voided", async () => {
    const s = await seed("ivapplied");
    const note = await mint(s);
    await tenantCtx.run(s.tenantId, () =>
      creditNotes.applyToInvoice(note.id, s.invoiceId, TEST_RECORDER, 20),
    );
    const ip = await paymentOf(s.invoiceId);
    await tenantCtx.run(s.tenantId, () => invoices.voidInvoice(s.invoiceId, s.jwt as any));
    expect((await rows(note.id)).slice(2)).toEqual([
      {
        action: "credit-note.unapplied",
        before: fig("ISSUED", 20),
        after: fig("ISSUED", 0),
        refs: [`Invoice:${s.invoiceId}`, `InvoicePayment:${ip.id}`],
        extra: { cause: "invoice-void" },
      },
    ]);
    const [voided] = await prisma.auditLog.findMany({
      where: { entityType: "invoice", entityId: s.invoiceId, action: "invoice.voided" },
    });
    expect((voided.meta as any).refs).toEqual(
      expect.arrayContaining([{ type: "CreditNote", id: note.id }]),
    );
  });
});
