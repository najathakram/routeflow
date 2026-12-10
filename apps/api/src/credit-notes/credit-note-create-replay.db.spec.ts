/**
 * IF-2c0 (DB lane; invoice-first decision 2026-12-01, PR 14): credit-note create and apply take an optional
 * Idempotency-Key and an optional `expectedInvoiceUpdatedAt`, both checked inside the writer's own transaction after
 * its own locks. A replay returns the first result and writes nothing; the same key with another body is 409
 * IDEMPOTENCY_KEY_CONFLICT; a stale invoice token is 409 INVOICE_STALE with no credit note. With no key, exactly today.
 *
 * Real CreditNotesService and IdempotencyService on real Postgres. Every tenant is a throwaway `qa-if2c0-<run>-<n>`
 * slug approved by `assertTestTenant`; `afterAll` deletes exactly the rows this file created. Collected only by
 * `jest.db.config.js`.
 */
import { randomUUID } from "crypto";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { Test } from "@nestjs/testing";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { CreditNotesService } from "./credit-notes.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { AuditService } from "../audit/audit.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { NumberingService } from "../import/numbering.service";
import { IdempotencyService } from "../common/idempotency.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

describeDb("IF-2c0: keyed, retry-safe credit-note create and apply: real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let creditNotes: CreditNotesService;
  let idem: IdempotencyService;
  const reserveNext = jest.fn();
  const tenantIds: string[] = [];
  const keyHashes: string[] = [];
  let seq = 0;
  let cnSeq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const anyMethod = new Proxy(
      {},
      { get: (_t, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : jest.fn()) },
    );
    reserveNext.mockImplementation(async () => `CN-IF2C0-${RUN}-${++cnSeq}`);
    const mod = await Test.createTestingModule({
      providers: [
        CreditNotesService,
        RegulatedLedgerService,
        CommissionEngineService,
        AuditService,
        IdempotencyService,
        { provide: PrismaService, useValue: prisma },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
        { provide: RouteFlowGateway, useValue: anyMethod },
        { provide: NumberingService, useValue: { reserveNext } },
      ],
    }).compile();
    creditNotes = mod.get(CreditNotesService);
    idem = mod.get(IdempotencyService);
  }, 120_000);

  beforeEach(() => reserveNext.mockClear());

  afterAll(async () => {
    const swallow = () => undefined;
    try {
      if (keyHashes.length) {
        await prisma.$executeRaw`DELETE FROM "IdempotencyKey" WHERE "keyHash" = ANY(${keyHashes})`.catch(
          swallow,
        );
      }
      for (const tenantId of tenantIds) {
        const where = { where: { tenantId } };
        await prisma.invoicePayment.deleteMany(where).catch(swallow);
        await prisma.creditNoteApplyBlock.deleteMany(where).catch(swallow);
        await (prisma as any).creditNoteItem.deleteMany(where).catch(swallow);
        await prisma.creditNote.deleteMany(where).catch(swallow);
        await prisma.invoiceItem.deleteMany(where).catch(swallow);
        await prisma.invoice.deleteMany(where).catch(swallow);
        await prisma.customer.deleteMany(where).catch(swallow);
        await prisma.user.deleteMany(where).catch(swallow);
        await prisma.auditLog.deleteMany(where).catch(swallow);
        await (prisma as any).tenantConfig.deleteMany(where).catch(swallow);
        await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
      }
    } finally {
      await prisma?.$disconnect();
    }
  }, 120_000);

  /** A tenant with one customer and one SENT invoice of 100.00, nothing paid. */
  async function seed(label: string) {
    seq += 1;
    const slug = assertTestTenant(
      `qa-if2c0-${RUN}-${seq}-${label}`,
      "credit-note-create-replay.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: `if2c0 ${slug}` } });
    tenantIds.push(tenant.id);
    const tenantId = tenant.id;
    await (prisma as any).tenantConfig.create({ data: { tenantId, timezone: "UTC" } });
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const customer = await prisma.customer.create({
      data: { userId: user.id, businessName: "Acme Retail", contactName: "Tester", tenantId },
    });
    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: customer.id,
        invoiceNumber: `INV-IF2C0-${RUN}-${seq}`,
        status: "SENT",
        subtotal: 100,
        taxAmount: 0,
        total: 100,
      },
    });
    // any: the service is called untyped (svc() below), so its results are read as any
    const as = (fn: () => Promise<any>): Promise<any> =>
      tenantCtx.run(tenantId, fn) as Promise<any>;
    const notes = () => prisma.creditNote.findMany({ where: { tenantId } });
    const creditPayments = () =>
      prisma.invoicePayment.findMany({ where: { tenantId, method: "CREDIT_NOTE" } });
    return { tenantId, customerId: customer.id, invoice, as, notes, creditPayments };
  }

  /** Untyped on purpose: the red run calls the service as it was, before the key arguments existed. */
  const svc = () => creditNotes as any;

  const createKey = (tenantId: string) => {
    const key = `cn-create-${randomUUID()}`;
    keyHashes.push(idem.hashFor(key, tenantId, "creditNoteCreate"));
    return key;
  };
  const applyKey = (tenantId: string, creditNoteId: string) => {
    const key = `cn-apply-${randomUUID()}`;
    keyHashes.push(idem.hashFor(key, tenantId, `creditNoteApply:${creditNoteId}`));
    return key;
  };

  it("same key twice: one credit note, the same id both times, one number reserved", async () => {
    const s = await seed("twice");
    const key = createKey(s.tenantId);
    const dto = {
      customerId: s.customerId,
      invoiceId: s.invoice.id,
      amount: 20,
      reason: "damaged",
    };

    const first = await s.as(() => svc().create(dto, {}, { idempotencyKey: key }));
    const second = await s.as(() => svc().create({ ...dto }, {}, { idempotencyKey: key }));

    // Today: 2 credit notes (40.00 of credit for one 20.00 request).
    expect(await s.notes()).toHaveLength(1);
    expect(second.id).toBe(first.id);
    expect(second.creditNoteNumber).toBe(first.creditNoteNumber);
    expect(reserveNext).toHaveBeenCalledTimes(1);
  });

  it("same key, two concurrent creates: one credit note, both callers get it", async () => {
    const s = await seed("race");
    const key = createKey(s.tenantId);
    const dto = { customerId: s.customerId, invoiceId: s.invoice.id, amount: 15 };

    const [a, b] = await Promise.all([
      s.as(() => svc().create({ ...dto }, {}, { idempotencyKey: key })),
      s.as(() => svc().create({ ...dto }, {}, { idempotencyKey: key })),
    ]);

    expect(await s.notes()).toHaveLength(1);
    expect(b.id).toBe(a.id);
  });

  it("same key, concurrent standalone credits (no invoice, so no shared row): still one credit note", async () => {
    // No invoice lock and no shared read: only the key itself stands between the two. A twin that commits while the
    // second waits on the key lock is outside its snapshot; the key's save must fail closed so the retry finds it.
    const s = await seed("race-standalone");
    for (let round = 0; round < 4; round++) {
      const key = createKey(s.tenantId);
      const dto = { customerId: s.customerId, amount: 7 + round };
      const out = await Promise.all(
        [0, 1].map(() => s.as(() => svc().create({ ...dto }, {}, { idempotencyKey: key }))),
      );
      expect(new Set(out.map((n: any) => n.id)).size).toBe(1);
    }
    expect(await s.notes()).toHaveLength(4);
  });

  it("same key, different body: 409 IDEMPOTENCY_KEY_CONFLICT and nothing written", async () => {
    const s = await seed("conflict");
    const key = createKey(s.tenantId);
    await s.as(() =>
      svc().create(
        { customerId: s.customerId, invoiceId: s.invoice.id, amount: 20 },
        {},
        { idempotencyKey: key },
      ),
    );

    const err = await s
      .as(() =>
        svc().create(
          { customerId: s.customerId, invoiceId: s.invoice.id, amount: 25 },
          {},
          { idempotencyKey: key },
        ),
      )
      .catch((e: any) => e);

    expect(err?.status).toBe(409);
    expect(err?.response?.code).toBe("IDEMPOTENCY_KEY_CONFLICT");
    expect(await s.notes()).toHaveLength(1);
    expect(reserveNext).toHaveBeenCalledTimes(1);
  });

  it("apply repeated for the same credit note and invoice: applied once; the second call returns the same result", async () => {
    const s = await seed("apply");
    const cn = await s.as(() => svc().create({ customerId: s.customerId, amount: 30 }));
    const key = applyKey(s.tenantId, cn.id);

    const first = await s.as(() =>
      svc().applyToInvoice(cn.id, s.invoice.id, TEST_RECORDER, undefined, { idempotencyKey: key }),
    );
    const second = await s.as(() =>
      svc().applyToInvoice(cn.id, s.invoice.id, TEST_RECORDER, undefined, { idempotencyKey: key }),
    );

    // Today: the second call is a 400 CREDIT_NOTE_NOT_APPLICABLE (the note is APPLIED), so a client retry after a
    // lost response reads as a failure.
    const pays = await s.creditPayments();
    expect(pays).toHaveLength(1);
    expect(Number(pays[0].amount)).toBe(30);
    expect(second.id).toBe(first.id);
    expect(second.status).toBe(first.status);
    expect(second.payments.map((p: any) => p.id)).toEqual(first.payments.map((p: any) => p.id));
    const note = await prisma.creditNote.findUnique({ where: { id: cn.id } });
    expect(Number(note!.amountUsed)).toBe(30);
  });

  it("W-1504 PR-3b: a keyed replay or a raced twin writes no second audit row (one created, one applied)", async () => {
    const s = await seed("audit-rows");
    const key = createKey(s.tenantId);
    const dto = { customerId: s.customerId, amount: 25 };
    const [a, b] = await Promise.all(
      [0, 1].map(() => s.as(() => svc().create({ ...dto }, {}, { idempotencyKey: key }))),
    );
    await s.as(() => svc().create({ ...dto }, {}, { idempotencyKey: key }));
    const aKey = applyKey(s.tenantId, a.id);
    for (let i = 0; i < 2; i++)
      await s.as(() =>
        svc().applyToInvoice(a.id, s.invoice.id, TEST_RECORDER, undefined, {
          idempotencyKey: aKey,
        }),
      );

    expect(b.id).toBe(a.id);
    const actions = (
      await prisma.auditLog.findMany({
        where: { tenantId: s.tenantId, entityType: "CreditNote", entityId: a.id },
        orderBy: { createdAt: "asc" },
      })
    ).map((r: any) => r.action);
    expect(actions).toEqual(["credit-note.created", "credit-note.applied"]);
  });

  it("apply, same key with a different amount: 409 IDEMPOTENCY_KEY_CONFLICT, nothing more applied", async () => {
    const s = await seed("apply-conflict");
    const cn = await s.as(() => svc().create({ customerId: s.customerId, amount: 30 }));
    const key = applyKey(s.tenantId, cn.id);
    await s.as(() =>
      svc().applyToInvoice(cn.id, s.invoice.id, TEST_RECORDER, 10, { idempotencyKey: key }),
    );

    const err = await s
      .as(() =>
        svc().applyToInvoice(cn.id, s.invoice.id, TEST_RECORDER, 12, { idempotencyKey: key }),
      )
      .catch((e: any) => e);

    expect(err?.status).toBe(409);
    expect(err?.response?.code).toBe("IDEMPOTENCY_KEY_CONFLICT");
    expect(await s.creditPayments()).toHaveLength(1);
  });

  it("expectedInvoiceUpdatedAt is stale after a payment: 409 INVOICE_STALE and no credit note", async () => {
    const s = await seed("stale");
    const token = s.invoice.updatedAt.toISOString();
    // A payment lands after the editor opened the invoice (its row moves on).
    await prisma.invoicePayment.create({
      data: { tenantId: s.tenantId, invoiceId: s.invoice.id, amount: 40, method: "CASH" },
    });
    await prisma.invoice.update({ where: { id: s.invoice.id }, data: { status: "PARTIAL" } });

    const err = await s
      .as(() =>
        svc().create(
          {
            customerId: s.customerId,
            invoiceId: s.invoice.id,
            amount: 20,
            expectedInvoiceUpdatedAt: token,
          },
          {},
          { idempotencyKey: createKey(s.tenantId) },
        ),
      )
      .catch((e: any) => e);

    // Today: the token is ignored and a 20.00 note is minted against an invoice the editor never saw paid.
    expect(err?.status).toBe(409);
    expect(err?.response?.code).toBe("INVOICE_STALE");
    expect(await s.notes()).toHaveLength(0);
    expect(reserveNext).not.toHaveBeenCalled();
  });

  it("apply with a stale expectedInvoiceUpdatedAt: 409 INVOICE_STALE, nothing applied", async () => {
    const s = await seed("apply-stale");
    const cn = await s.as(() => svc().create({ customerId: s.customerId, amount: 30 }));
    const token = s.invoice.updatedAt.toISOString();
    await prisma.invoice.update({ where: { id: s.invoice.id }, data: { notes: "moved on" } });

    const err = await s
      .as(() =>
        svc().applyToInvoice(cn.id, s.invoice.id, TEST_RECORDER, undefined, {
          idempotencyKey: applyKey(s.tenantId, cn.id),
          expectedInvoiceUpdatedAt: token,
        }),
      )
      .catch((e: any) => e);

    expect(err?.status).toBe(409);
    expect(err?.response?.code).toBe("INVOICE_STALE");
    expect(await s.creditPayments()).toHaveLength(0);
  });

  it("a current expectedInvoiceUpdatedAt is accepted on create and on apply", async () => {
    const s = await seed("current");
    const cn = await s.as(() =>
      svc().create({
        customerId: s.customerId,
        invoiceId: s.invoice.id,
        amount: 10,
        expectedInvoiceUpdatedAt: s.invoice.updatedAt.toISOString(),
      }),
    );
    const inv = await prisma.invoice.findUnique({ where: { id: s.invoice.id } });

    await s.as(() =>
      svc().applyToInvoice(cn.id, s.invoice.id, TEST_RECORDER, undefined, {
        expectedInvoiceUpdatedAt: inv!.updatedAt.toISOString(),
      }),
    );

    expect(await s.creditPayments()).toHaveLength(1);
  });

  it("L1 (R-1321): apply twice with one key and the SAME token: the retry replays (key before token), one credit payment", async () => {
    const s = await seed("apply-retry-token");
    const cn = await s.as(() => svc().create({ customerId: s.customerId, amount: 30 }));
    const key = applyKey(s.tenantId, cn.id);
    const token = s.invoice.updatedAt.toISOString();
    const guards = { idempotencyKey: key, expectedInvoiceUpdatedAt: token };

    const first = await s.as(() =>
      svc().applyToInvoice(cn.id, s.invoice.id, TEST_RECORDER, undefined, guards),
    );
    // The first apply moved the invoice on, so its token is now stale: a token-first check would 409 the retry.
    const second = await s.as(() =>
      svc().applyToInvoice(cn.id, s.invoice.id, TEST_RECORDER, undefined, guards),
    );

    expect(second.id).toBe(first.id);
    const pays = await s.creditPayments();
    expect(pays).toHaveLength(1);
    expect(Number(pays[0].amount)).toBe(30);
  });

  it("L2 (R-1321): the invoice moves after the create pre-check: the in-transaction token re-check is 409 INVOICE_STALE, no credit note", async () => {
    const s = await seed("create-intx-stale");
    const token = s.invoice.updatedAt.toISOString();
    // The number is reserved between the standalone pre-check and the transaction: move the invoice right there, so
    // only the re-check against the LOCKED row can see it.
    reserveNext.mockImplementationOnce(async () => {
      await prisma.invoice.update({ where: { id: s.invoice.id }, data: { notes: "moved on" } });
      return `CN-IF2C0-${RUN}-${++cnSeq}`;
    });

    const err = await s
      .as(() =>
        svc().create(
          {
            customerId: s.customerId,
            invoiceId: s.invoice.id,
            amount: 20,
            expectedInvoiceUpdatedAt: token,
          },
          {},
          { idempotencyKey: createKey(s.tenantId) },
        ),
      )
      .catch((e: any) => e);

    expect(reserveNext).toHaveBeenCalledTimes(1); // the pre-check passed: the token was current then
    expect(err?.status).toBe(409);
    expect(err?.response?.code).toBe("INVOICE_STALE");
    expect(await s.notes()).toHaveLength(0);
  });

  it("no key header (guard): as today, two creates make two credit notes", async () => {
    const s = await seed("nokey");
    const dto = { customerId: s.customerId, invoiceId: s.invoice.id, amount: 5 };

    await s.as(() => svc().create({ ...dto }));
    await s.as(() => svc().create({ ...dto }));

    expect(await s.notes()).toHaveLength(2);
    expect(reserveNext).toHaveBeenCalledTimes(2);
  });
});
