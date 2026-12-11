/**
 * W-1471 A2 allocation guard under a real two-connection race (written by the R-480 reviewer, adopted in the A2
 * follow-up). Two connections, one invoice ($100), two standalone payments in flight: the winner holds its
 * transaction open inside `inTx`; the loser starts while the winner holds the invoice lock, must BLOCK on it, and
 * then must read the winner's committed payment. Red with the guard off and with the invoice lock off.
 * SAFETY: throwaway `qa-a2race-<run>-<n>` tenants only (assertTestTenant); afterAll deletes what it made.
 */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { Test } from "@nestjs/testing";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { ConflictException } from "@nestjs/common";
import { randomUUID } from "crypto";
import { InvoicesService } from "./invoices.service";
import { InvoicePdfService } from "./invoice-pdf.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { EmailService } from "../email/email.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { AuthorizationGuardService } from "../authorizations/authorization-guard.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { MessagingService } from "../messaging/messaging.service";
import { StorageService } from "../storage/storage.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { EntitlementAuthority } from "../billing/entitlement-authority.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { NumberingService } from "../import/numbering.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import {
  describeDb,
  requireLocalDatabaseUrl,
  waitForBlockedSession,
} from "../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");
const RUN = randomUUID().slice(0, 8);
let seq = 0;

async function build(prisma: PrismaService, tenantCtx: TenantContextService) {
  const m = await Test.createTestingModule({
    providers: [
      InvoicesService,
      NumberingService,
      { provide: SellingRestrictionsService, useValue: { assertLinesSellable: jest.fn() } },
      { provide: PrismaService, useValue: prisma },
      { provide: TenantContextService, useValue: tenantCtx },
      { provide: RouteFlowGateway, useValue: { emitInvoiceUpdated: jest.fn() } },
      { provide: EmailService, useValue: { sendInvoice: jest.fn(), isEmailConfigured: jest.fn() } },
      { provide: InvoicePdfService, useValue: { getOrGenerate: jest.fn() } },
      {
        provide: SystemConfigService,
        useValue: {
          get: jest.fn().mockResolvedValue(null),
          getAll: jest.fn().mockResolvedValue({}),
          set: jest.fn(),
        },
      },
      {
        provide: RegulatedLedgerService,
        useValue: { writeSaleEntries: jest.fn(), reverseInvoiceEntries: jest.fn() },
      },
      {
        provide: AuthorizationGuardService,
        useValue: {
          assertAuthorizedOrThrow: jest.fn().mockResolvedValue(undefined),
          checkAuthorized: jest.fn().mockResolvedValue({ blocked: [] }),
        },
      },
      {
        provide: CreditNotesService,
        useValue: {
          autoApplyOldestCreditsInTx: jest
            .fn()
            .mockResolvedValue({ applied: 0, invoiceStatus: null }),
          releaseInvoiceCreditsInTx: jest.fn().mockResolvedValue([]),
        },
      },
      {
        provide: MessagingService,
        useValue: { notify: jest.fn().mockResolvedValue([]), notifyEvent: jest.fn() },
      },
      { provide: StorageService, useValue: {} },
      { provide: EntitlementAuthority, useValue: { can: jest.fn().mockResolvedValue(false) } },
      { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
      {
        provide: CommissionEngineService,
        useValue: { syncInvoiceCommissionSafe: jest.fn().mockResolvedValue(undefined) },
      },
    ],
  }).compile();
  return m.get(InvoicesService);
}

describeDb("W-1471 A2 allocation guard under a real two-connection race", () => {
  let ctx: TenantContextService;
  let pA: PrismaService;
  let pB: PrismaService;
  let iA: InvoicesService;
  let iB: InvoicesService;
  const tenants: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    ctx = new TenantContextService();
    pA = new PrismaService(ctx);
    pB = new PrismaService(ctx);
    await pA.$connect();
    await pB.$connect();
    iA = await build(pA, ctx);
    iB = await build(pB, ctx);
  });

  afterAll(async () => {
    for (const tenantId of tenants) {
      await pA.auditLog.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await pA.advancePayment.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await pA.invoicePayment
        .deleteMany({ where: { invoice: { tenantId } } })
        .catch(() => undefined);
      await pA.invoice.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await pA.paymentCounter.deleteMany({ where: { id: tenantId } }).catch(() => undefined);
      await pA.customer.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await pA.user.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await pA.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
    }
    await pA?.$disconnect();
    await pB?.$disconnect();
  });

  async function seed() {
    seq += 1;
    const slug = assertTestTenant(`qa-a2race-${RUN}-${seq}`, "allocation-guard-race.db.spec.ts");
    const tenant = await pA.tenant.create({ data: { slug, name: `R480 ${slug}` } });
    tenants.push(tenant.id);
    const user = await pA.user.create({
      data: {
        email: `${tenant.id}@example.invalid`,
        username: tenant.id,
        role: "CUSTOMER",
        tenantId: tenant.id,
      },
    });
    const customer = await pA.customer.create({
      data: { userId: user.id, businessName: "R480 c", contactName: "R480", tenantId: tenant.id },
    });
    const invoice = await pA.invoice.create({
      data: {
        tenantId: tenant.id,
        customerId: customer.id,
        invoiceNumber: `INV-R480-${randomUUID().slice(0, 8)}`,
        status: "SENT",
        subtotal: 100,
        total: 100,
      },
    });
    const as = <T>(fn: () => Promise<T>) => ctx.run(tenant.id, fn);
    const dto = (amount: number, seenBalance?: number) =>
      ({
        customerId: customer.id,
        totalAmount: amount,
        method: "CASH",
        allocations: [
          { invoiceId: invoice.id, amount, ...(seenBalance == null ? {} : { seenBalance }) },
        ],
      }) as any;
    const paid = async () =>
      (
        await pA.invoicePayment.findMany({ where: { invoiceId: invoice.id, status: "PAID" } })
      ).reduce((s, p) => s + Number(p.amount), 0);
    return { as, dto, paid };
  }

  async function race(
    s: Awaited<ReturnType<typeof seed>>,
    winner: { amount: number; seen?: number; check: "SEEN_MATCHES" | "WITHIN_BALANCE" },
    loser: { amount: number; seen?: number; check: "SEEN_MATCHES" | "WITHIN_BALANCE" },
  ) {
    let inTx!: () => void;
    const held = new Promise<void>((r) => (inTx = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const w = s.as(() =>
      iA.recordStandalonePayment(s.dto(winner.amount, winner.seen), {
        by: TEST_RECORDER,
        source: "STAFF_ALLOCATION",
        allocationCheck: winner.check,
        inTx: async () => {
          inTx();
          await gate;
        },
      }),
    );
    await held;
    const l = s
      .as(() =>
        iB.recordStandalonePayment(s.dto(loser.amount, loser.seen), {
          by: TEST_RECORDER,
          source: "STAFF_ALLOCATION",
          allocationCheck: loser.check,
        }),
      )
      .catch((e) => e);
    await waitForBlockedSession(pA as any); // the loser really waits on the winner's lock
    release();
    return { w: await w, l: await l };
  }

  it("SEEN_MATCHES: both tabs saw $100; the winner pays $30; the blocked loser reads $70 and is refused", async () => {
    const s = await seed();
    const { l } = await race(
      s,
      { amount: 30, seen: 100, check: "SEEN_MATCHES" },
      { amount: 100, seen: 100, check: "SEEN_MATCHES" },
    );
    expect(l).toBeInstanceOf(ConflictException);
    expect((l as ConflictException).getResponse()).toMatchObject({
      code: "ALLOCATION_BALANCE_CHANGED",
      changed: [{ seenBalance: 100, balance: 70 }],
    });
    expect(await s.paid()).toBe(30);
  }, 60_000);

  it("WITHIN_BALANCE: winner $60, loser $60 computed against the stale $100 is refused; no overpay", async () => {
    const s = await seed();
    const { l } = await race(
      s,
      { amount: 60, check: "WITHIN_BALANCE" },
      { amount: 60, check: "WITHIN_BALANCE" },
    );
    expect(l).toBeInstanceOf(ConflictException);
    expect((l as ConflictException).getResponse()).toMatchObject({
      code: "ALLOCATION_BALANCE_CHANGED",
      changed: [{ balance: 40 }],
    });
    expect(await s.paid()).toBe(60);
  }, 60_000);

  it("SEEN_MATCHES: winner pays it off; the loser reads a settled 0 and is refused", async () => {
    const s = await seed();
    const { l } = await race(
      s,
      { amount: 100, seen: 100, check: "SEEN_MATCHES" },
      { amount: 100, seen: 100, check: "SEEN_MATCHES" },
    );
    expect(l).toBeInstanceOf(ConflictException);
    expect(await s.paid()).toBe(100);
  }, 60_000);
});
