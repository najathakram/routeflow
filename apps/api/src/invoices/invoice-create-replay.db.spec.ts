/**
 * IF-1a (DB lane): two CONCURRENT POST /invoices under one Idempotency-Key make exactly one invoice; both callers get
 * it. A sequential replay reserves no second number. Real InvoicesService, NumberingService and IdempotencyService on
 * real Postgres. The tenant is a throwaway `qa-if1a-<run>` slug approved by `assertTestTenant`; `afterAll` deletes
 * exactly the rows this file created. Collected only by `jest.db.config.js`.
 */
jest.mock("./invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import type { InjectionToken, Provider } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { InvoicesService } from "./invoices.service";
import { InvoicePdfService } from "./invoice-pdf.service";
import { writeInvoicePdfPointer } from "./invoice-pdf-pointer";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { NumberingService } from "../import/numbering.service";
import { IdempotencyService } from "../common/idempotency.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { EmailService } from "../email/email.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { StorageService } from "../storage/storage.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { AuthorizationGuardService } from "../authorizations/authorization-guard.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { MessagingService } from "../messaging/messaging.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { entitlementAuthorityFromEntitlements } from "../testing/entitlement-authority-provider";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

/** Untyped on purpose: the red run calls the service as it was, before `idempotencyKey` existed. */
const keyed = (idempotencyKey: string): any => ({ source: "request", idempotencyKey });

describeDb("IF-1a POST /invoices Idempotency-Key, real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let invoices: InvoicesService;
  let idem: IdempotencyService;
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(`qa-if1a-${run}`, "invoice-create-replay.db.spec.ts");
  const keys: string[] = [];
  let tenantId = "";
  let customerId = "";
  let userId = "";

  const inTenant = <T>(fn: () => Promise<T>) => tenantCtx.run(tenantId, fn);
  const dto = (unitPrice = 10): any => ({
    customerId,
    items: [{ description: "Widget", qty: 1, unitPrice }],
  });
  const create = (key: string, unitPrice = 10) => {
    keys.push(key);
    return inTenant(() => invoices.create(dto(unitPrice), undefined, keyed(key)));
  };
  const invoiceRows = () => prisma.invoice.findMany({ where: { tenantId } });
  const seq = (n: string) => Number(n.match(/(\d+)$/)?.[1]);

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const stub = (provide: InjectionToken, useValue: unknown = {}): Provider => ({
      provide,
      useValue,
    });
    const module = await Test.createTestingModule({
      providers: [
        InvoicesService,
        NumberingService,
        IdempotencyService,
        stub(PrismaService, prisma),
        stub(SellingRestrictionsService, { assertLinesSellable: jest.fn() }),
        stub(SystemConfigService, {
          get: jest.fn().mockResolvedValue(null),
          getAll: jest.fn().mockResolvedValue({}),
        }),
        stub(EntitlementsService, { hasFlag: jest.fn().mockResolvedValue(false) }),
        entitlementAuthorityFromEntitlements,
        ...[
          RouteFlowGateway,
          EmailService,
          InvoicePdfService,
          StorageService,
          RegulatedLedgerService,
          AuthorizationGuardService,
          CreditNotesService,
          MessagingService,
          CommissionEngineService,
        ].map((p) => ({ provide: p, useValue: {} })),
      ],
    }).compile();
    invoices = module.get(InvoicesService);
    (invoices as any).ledger.settleRegulatedLedger = async () => ({});
    (invoices as any).commissionEngine.syncInvoiceCommissionSafe = async () => undefined;
    idem = module.get(IdempotencyService);

    tenantId = (await prisma.tenant.create({ data: { slug, name: `IF1a ${slug}` } })).id;
    await (prisma as any).tenantConfig.create({ data: { tenantId, timezone: "UTC" } });
    const user = await prisma.user.create({
      data: {
        email: `if1a-${run}@example.test`,
        username: `if1a-${run}`,
        role: "CUSTOMER",
        tenantId,
      },
    });
    userId = user.id;
    customerId = (
      await prisma.customer.create({
        data: { userId, businessName: "Acme Retail", contactName: "Tester", tenantId },
      })
    ).id;
  }, 120_000);

  beforeEach(async () => {
    await prisma.invoiceItem.deleteMany({ where: { tenantId } });
    await prisma.invoice.deleteMany({ where: { tenantId } });
  });

  afterAll(async () => {
    try {
      const hashes = keys.map((k) => idem.hashFor(k, tenantId, "invoiceCreate"));
      await prisma.$executeRaw`DELETE FROM "IdempotencyKey" WHERE "keyHash" = ANY(${hashes})`;
      await prisma.invoiceItem.deleteMany({ where: { tenantId } });
      await prisma.invoice.deleteMany({ where: { tenantId } });
      await (prisma as any).numberingSequence.deleteMany({ where: { tenantId } });
      await prisma.customer.deleteMany({ where: { tenantId } });
      await prisma.user.deleteMany({ where: { tenantId } });
      await (prisma as any).tenantConfig.deleteMany({ where: { tenantId } });
      await prisma.tenant.deleteMany({ where: { id: tenantId } });
    } finally {
      await prisma?.$disconnect();
    }
  }, 120_000);

  it("4. two concurrent creates under one key: exactly one invoice, and both callers get it", async () => {
    const key = `if1a-race-${run}`;
    const [a, b]: any[] = await Promise.all([create(key), create(key)]);
    const rows = await invoiceRows();
    expect(rows).toHaveLength(1);
    expect(a.id).toBe(rows[0].id);
    expect(b.id).toBe(rows[0].id);
    expect(b.invoiceNumber).toBe(rows[0].invoiceNumber);
    for (const inv of [a, b]) expect(inv).not.toHaveProperty("changedSince"); // W-3358
    // R-635 LOW: a loser that passed before() before the winner's key was visible reserved a number (B100):
    // that number is the gap (+2). A loser that replays after the key is visible reserves none (+1). Which one
    // happens is timing (B1653), so both are right; a repeated number never is.
    const next: any = await create(`if1a-race-next-${run}`);
    expect([1, 2]).toContain(seq(next.invoiceNumber) - seq(rows[0].invoiceNumber));
    const numbers = (await invoiceRows()).map((r: any) => r.invoiceNumber);
    expect(numbers).toHaveLength(2);
    expect(new Set(numbers).size).toBe(numbers.length);
  });

  it("4d. R-635 M1: a replay whose invoice was deleted is a 410 and burns no number", async () => {
    const first: any = await create(`if1a-gone-${run}`);
    await prisma.invoiceItem.deleteMany({ where: { invoiceId: first.id } });
    await prisma.invoice.deleteMany({ where: { id: first.id } });
    const err: any = await create(`if1a-gone-${run}`).then(
      (inv) => inv,
      (e) => e,
    );
    expect(err?.getStatus?.()).toBe(410);
    expect(err?.getResponse?.()).toMatchObject({ code: "INVOICE_REPLAY_TARGET_REMOVED" });
    expect(await invoiceRows()).toHaveLength(0);
    const next: any = await create(`if1a-gone-next-${run}`);
    expect(seq(next.invoiceNumber)).toBe(seq(first.invoiceNumber) + 1);
  });

  it("4e. R-633: a replay whose invoice was voided is the same 410 and burns no number", async () => {
    const first: any = await create(`if1a-void-${run}`);
    await prisma.invoice.updateMany({ where: { id: first.id }, data: { status: "VOID" } });
    const err: any = await create(`if1a-void-${run}`).then(
      (inv) => inv,
      (e) => e,
    );
    expect(err?.getStatus?.()).toBe(410);
    expect(err?.getResponse?.()).toMatchObject({ code: "INVOICE_REPLAY_TARGET_REMOVED" });
    expect(await invoiceRows()).toHaveLength(1);
    const next: any = await create(`if1a-void-next-${run}`);
    expect(seq(next.invoiceNumber)).toBe(seq(first.invoiceNumber) + 1);
  });

  it("4f. W-3296: the same save 13 days later is still the same invoice (the web keeps the draft and its key 14 days)", async () => {
    const key = `if1a-late-${run}`;
    const first: any = await create(key);
    const at = new Date(Date.now() - 13 * 24 * 60 * 60 * 1000);
    await prisma.$executeRaw`UPDATE "IdempotencyKey" SET "createdAt" = ${at} WHERE "keyHash" = ${idem.hashFor(key, tenantId, "invoiceCreate")}`;
    const late: any = await create(key);
    expect(await invoiceRows()).toHaveLength(1);
    expect(late.id).toBe(first.id);
    expect(late.replayed).toBe(true); // the client then says "already saved"
    await age(key, 40 * 24); // no upper limit: a draft restored late is still that invoice
    expect(((await create(key)) as any).id).toBe(first.id);
    expect(await invoiceRows()).toHaveLength(1);
  });

  /** Re-dates the key's row, as if it had been written `hours` ago. */
  const age = (key: string, hours: number) =>
    prisma.$executeRaw`UPDATE "IdempotencyKey" SET "createdAt" = ${new Date(Date.now() - hours * 60 * 60 * 1000)} WHERE "keyHash" = ${idem.hashFor(key, tenantId, "invoiceCreate")}`;
  const voidInvoice = (id: string) =>
    prisma.invoice.updateMany({ where: { id }, data: { status: "VOID" } });

  it("4g. after 25 h a changed body saves, and a voided invoice saves", async () => {
    const changed = `if1a-old-changed-${run}`;
    await create(changed);
    await age(changed, 25);
    await create(changed, 11);
    expect(await invoiceRows()).toHaveLength(2);
    await prisma.invoiceItem.deleteMany({ where: { tenantId } });
    await prisma.invoice.deleteMany({ where: { tenantId } });
    const voided = `if1a-old-void-${run}`;
    const first: any = await create(voided);
    await voidInvoice(first.id);
    await age(voided, 25);
    const next: any = await create(voided);
    const rows = await invoiceRows();
    expect(rows).toHaveLength(2);
    expect(rows.filter((r: any) => r.status !== "VOID").map((r: any) => r.id)).toEqual([next.id]);
  });

  it("4h. after 25 h and a void, two at once make one new invoice", async () => {
    const key = `if1a-old-race-${run}`;
    const first: any = await create(key);
    await voidInvoice(first.id);
    await age(key, 25);
    const [a, b]: any[] = await Promise.all([create(key), create(key)]);
    expect(await invoiceRows()).toHaveLength(2);
    expect(a.id).toBe(b.id);
    expect(a.id).not.toBe(first.id);
  });

  const save = (key: string, send = false): Promise<any> => {
    keys.push(key);
    const body = { ...dto(50), ...(send ? { send: true } : {}) };
    return inTenant(() => invoices.create(body, undefined, keyed(key)));
  };
  /** A key saved before the change keeps no time. */
  const withoutTime = (key: string) =>
    prisma.$executeRaw`UPDATE "IdempotencyKey" SET "response" = ("response"::jsonb - 'updatedAt')::text WHERE "keyHash" = ${idem.hashFor(key, tenantId, "invoiceCreate")}`;
  /** What the open form does next: it saves 20.00 onto the invoice it was handed. */
  const saveOver = (inv: any) =>
    inTenant(() =>
      invoices.update(
        inv.id,
        {
          items: [{ description: "Widget", qty: 1, unitPrice: 20 }],
          expectedUpdatedAt: new Date(inv.updatedAt).toISOString(),
        } as any,
        { sub: userId, role: "TENANT_ADMIN", tenantId } as any,
      ),
    );
  const totals = async (firstId: string) => {
    const rows = await invoiceRows();
    return { first: Number(rows.find((r: any) => r.id === firstId)?.total), count: rows.length };
  };

  it.each([
    ["edited", { subject: "changed by the office" }],
    ["sent", { status: "SENT" }],
  ])("4k. after two days an invoice the office %s keeps its 50.00", async (name, data) => {
    const key = `if1a-office-${name}-${run}`;
    const first = await save(key);
    await prisma.invoice.update({ where: { id: first.id }, data: data as any });
    await age(key, 48);
    await saveOver(await save(key));
    expect(await totals(first.id)).toEqual({ first: 50, count: 2 });
  });

  it("4l. after two days an untouched draft still comes back; a key saved before this change makes a new one", async () => {
    const key = `if1a-untouched-${run}`;
    const first = await save(key);
    await age(key, 48);
    expect((await save(key)).id).toBe(first.id);
    expect(await invoiceRows()).toHaveLength(1);
    await withoutTime(key);
    expect((await save(key)).id).not.toBe(first.id);
    expect(await invoiceRows()).toHaveLength(2);
  });

  it("4m. after two days Save and send still gets its sent invoice back; within a day an edited draft does too", async () => {
    const sent = `if1a-sent-${run}`;
    const send = jest.spyOn(invoices, "send").mockImplementation(async (id: string) => {
      return (await prisma.invoice.update({ where: { id }, data: { status: "SENT" } })) as any;
    });
    const first = await save(sent, true);
    await age(sent, 48);
    expect(await save(sent, true)).toMatchObject({ id: first.id, status: "SENT", replayed: true });
    await withoutTime(sent);
    expect((await save(sent, true)).id).toBe(first.id); // sent stays sent: never two for one Save and send
    expect(send).toHaveBeenCalledTimes(1);
    send.mockRestore();
    const day = `if1a-same-day-${run}`;
    const draft = await save(day);
    await prisma.invoice.update({ where: { id: draft.id }, data: { subject: "edited" } });
    expect((await save(day)).id).toBe(draft.id);
    expect(await invoiceRows()).toHaveLength(2);
  });

  it("4n. W-3358: a replay says when its invoice was saved again since; the older form's save is refused", async () => {
    const key = `if1a-since-${run}`;
    const first = await save(key);
    await writeInvoicePdfPointer(prisma, tenantId, first.id, "qa.pdf"); // a PDF is not a save
    const same = await save(key);
    expect(same).toMatchObject({ id: first.id, replayed: true });
    expect(same).not.toHaveProperty("changedSince");
    await saveOver(first); // 50.00 becomes 20.00
    const again = await save(key);
    expect(again).toMatchObject({ id: first.id, replayed: true, changedSince: true });
    expect(Number(again.total)).toBe(20);
    const err: any = await saveOver(first).catch((e) => e);
    expect(err?.getResponse?.()).toMatchObject({ code: "INVOICE_STALE" });
    expect(await totals(first.id)).toEqual({ first: 20, count: 1 });
  });

  it("4o. W-3358: Save and send answered again is never 'saved again since': the send moved the time", async () => {
    const send = jest.spyOn(invoices, "send").mockImplementation(async (id: string) => {
      return (await prisma.invoice.update({ where: { id }, data: { status: "SENT" } })) as any;
    });
    const key = `if1a-since-sent-${run}`;
    const first = await save(key, true);
    const again = await save(key, true);
    expect(again).toMatchObject({ id: first.id, status: "SENT", replayed: true });
    expect(again).not.toHaveProperty("changedSince");
    expect(send).toHaveBeenCalledTimes(1);
    send.mockRestore();
  });

  it("4i. W-3296: the same body typed again weeks later on a new form (a new key) makes a second invoice", async () => {
    const old = `if1a-again-old-${run}`;
    const first: any = await create(old);
    await age(old, 21 * 24);
    const second: any = await create(`if1a-again-new-${run}`);
    expect(await invoiceRows()).toHaveLength(2);
    expect(second.id).not.toBe(first.id);
    expect(second).not.toHaveProperty("replayed");
  });

  it("4j. W-3296: the same basket for the same customer every week is never caught", async () => {
    const made: any[] = [];
    for (const daysAgo of [21, 14, 7, 0]) {
      const key = `if1a-weekly-${daysAgo}-${run}`;
      made.push(await create(key));
      await age(key, daysAgo * 24);
    }
    expect(await invoiceRows()).toHaveLength(4);
    expect(new Set(made.map((m) => m.id)).size).toBe(4);
    for (const m of made) expect(m).not.toHaveProperty("replayed");
  });

  it("4b. a sequential replay reserves no number: the next new invoice takes the very next one", async () => {
    const first: any = await create(`if1a-seq-${run}`);
    const replay: any = await create(`if1a-seq-${run}`);
    const next: any = await create(`if1a-next-${run}`);
    expect(replay.id).toBe(first.id);
    expect(await invoiceRows()).toHaveLength(2);
    expect(seq(next.invoiceNumber)).toBe(seq(first.invoiceNumber) + 1);
  });

  it("4c. the same key with a different body is a 409 INVOICE_CREATE_KEY_CONFLICT and writes nothing", async () => {
    await create(`if1a-diff-${run}`, 10);
    const err: any = await create(`if1a-diff-${run}`, 11).then(
      (inv) => inv,
      (e) => e,
    );
    expect(err?.getResponse?.()).toMatchObject({ code: "INVOICE_CREATE_KEY_CONFLICT" });
    expect(await invoiceRows()).toHaveLength(1);
  });
});
