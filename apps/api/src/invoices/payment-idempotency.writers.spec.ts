import type { PaymentMethod } from "@prisma/client";
import { TEST_RECORDER } from "../common/testing/test-recorder";
// Prevent Jest from traversing ESM-only dependencies (mirrors invoices.service.spec.ts).
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({
  compressDocument: jest.fn(),
}));

// Row 498: a payment with a reference runs under the `payment-ref` advisory lock (a real pooled connection); this
// unit spec has no database, so the lock is a pass-through here (its behaviour is payment-ref-dedupe.writers.spec.ts).
jest.mock("../common/db-locks", () => ({
  ...jest.requireActual("../common/db-locks"),
  withAdvisoryLock: jest.fn(async (_opts: unknown, fn: () => unknown) => ({
    acquired: true,
    value: await fn(),
  })),
}));

import { Test, TestingModule } from "@nestjs/testing";
import { ConfigService } from "@nestjs/config";
import { InvoiceStatus } from "@prisma/client";
import { InvoicesService } from "./invoices.service";
import { InvoicePdfService } from "./invoice-pdf.service";
import { CustomersService } from "../customers/customers.service";
import { PrismaService } from "../prisma/prisma.service";
import { NumberingService } from "../import/numbering.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { EmailService } from "../email/email.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { StorageService } from "../storage/storage.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { AuthorizationGuardService } from "../authorizations/authorization-guard.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { MessagingService } from "../messaging/messaging.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { EntitlementAuthority } from "../billing/entitlement-authority.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { MeterService } from "../billing/meter.service";
import { PlanCatalogService } from "../billing/plan-catalog.service";

/**
 * SA-824 (row 661 step 1): a duplicate submit of a customer money-in writer with the same
 * `Idempotency-Key` records ONE payment set. Drives the REAL writers (`recordStandalonePayment`,
 * `recordPayment`, `createAdvancePayment`) over a transactional in-memory ledger: every money row
 * and every key row written inside a transaction is staged and only lands on commit, so a throw
 * after the claim (MUST d) leaves neither. The key claim is the writer's raw
 * `INSERT ... ON CONFLICT DO NOTHING RETURNING id`, answered by the fake from the committed rows.
 *
 * It imports nothing that is new with SA-824 and passes the key through `as any`, so it runs
 * unchanged on master, where it fails for the bug itself: two submits write two payment sets.
 * The real-Postgres two-connection race (MUST b) is payment-idempotency.db.spec.ts.
 */

const CONFLICT = "IDEMPOTENCY_KEY_CONFLICT";

interface KeyRow {
  id: string;
  tenantId: string;
  key: string;
  scope: string | null;
  requestHash: string | null;
  result: unknown;
  /** SA-824 race ruling 1: CLAIMED / COMPLETED / TOMBSTONED (read off the SQL the writer sends). */
  state?: string;
  paymentGroupId?: string | null;
  advancePaymentId?: string | null;
}
interface Stage {
  pays: any[];
  advs: any[];
  keys: KeyRow[];
}

describe("SA-824 customer money-in writers replay on the Idempotency-Key", () => {
  let invoices: InvoicesService;
  let customers: CustomersService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let ledger: Stage;
  let stage: Stage | null;
  let tenant: string;
  let seq: number;
  /** When set, the next commission sync (after the claim and the payment rows) throws once. */
  let failAfterClaim: boolean;

  const sqlOf = (strings: TemplateStringsArray | string[]) => Array.from(strings).join("?");

  function installLedger() {
    ledger = { pays: [], advs: [], keys: [] };
    stage = null;
    tenant = "tenant-a";
    seq = 0;
    failAfterClaim = false;
    prisma.getTenantId.mockImplementation(() => tenant);

    const raw = {
      $queryRaw: jest.fn(async (strings: TemplateStringsArray, ...v: any[]) => {
        if (sqlOf(strings).includes('"AdvancePayment"')) return [{ tenantId: tenant, balance: 0 }]; // W-1504 PR-3a audit reads
        if (!sqlOf(strings).includes('INSERT INTO "PaymentIdempotencyKey"')) return [];
        const [id, tenantId, key, scope, requestHash] = v;
        const all = [...ledger.keys, ...(stage?.keys ?? [])];
        if (all.some((k) => k.tenantId === tenantId && k.key === key)) return [];
        const state = sqlOf(strings).includes("'CLAIMED'") ? "CLAIMED" : undefined;
        stage!.keys.push({ id, tenantId, key, scope, requestHash, result: {}, state });
        return [{ id }];
      }),
      $executeRaw: jest.fn(async (strings: TemplateStringsArray, ...v: any[]) => {
        if (!sqlOf(strings).includes('UPDATE "PaymentIdempotencyKey"')) return 0;
        const [result, paymentGroupId, advancePaymentId, id, tenantId] = v;
        const row = stage!.keys.find((k) => k.id === id && k.tenantId === tenantId);
        if (!row) return 0;
        Object.assign(row, { result: JSON.parse(result), paymentGroupId, advancePaymentId });
        if (sqlOf(strings).includes("'COMPLETED'")) row.state = "COMPLETED";
        return 1;
      }),
    };
    prisma.tenantTransaction.mockImplementation(async (fn: (tx: any) => Promise<unknown>) => {
      stage = { pays: [], advs: [], keys: [] };
      try {
        const out = await fn({ ...prisma, ...raw });
        ledger.pays.push(...stage.pays);
        ledger.advs.push(...stage.advs);
        ledger.keys.push(...stage.keys);
        return out;
      } finally {
        stage = null;
      }
    });
    (prisma as any).$rawSpy = raw;

    prisma.invoicePayment.create.mockImplementation(async ({ data }: any) => {
      const row = { id: `pay-${++seq}`, ...data };
      (stage?.pays ?? ledger.pays).push({ ...row, tenantId: tenant });
      return row;
    });
    prisma.advancePayment.create.mockImplementation(async ({ data }: any) => {
      const row = { id: `adv-${++seq}`, ...data };
      (stage?.advs ?? ledger.advs).push({ ...row, tenantId: tenant });
      return row;
    });
    prisma.invoicePayment.findMany.mockImplementation(async (a: any) => {
      const ids: string[] | undefined = a?.where?.id?.in;
      return ids ? ledger.pays.filter((p) => ids.includes(p.id)) : [];
    });
    prisma.advancePayment.findFirst.mockImplementation(async (a: any) => {
      const row = ledger.advs.find((r) => r.id === a?.where?.id && r.tenantId === tenant);
      return row ? { balance: row.balance } : null;
    });
    const keyStore = {
      findFirst: jest.fn(async (a: any) => {
        const row = ledger.keys.find((k) => k.tenantId === tenant && k.key === a?.where?.key);
        return row ? { ...row } : null;
      }),
    };
    prisma.forTenant.mockImplementation((() => ({
      ...prisma,
      paymentIdempotencyKey: keyStore,
    })) as unknown as typeof prisma.forTenant);
  }

  /** Payment rows / advances committed for the current tenant. */
  const committed = () => ({
    pays: ledger.pays.filter((p) => p.tenantId === tenant),
    advs: ledger.advs.filter((a) => a.tenantId === tenant),
  });

  beforeEach(async () => {
    prisma = createMockPrisma();
    const commission = {
      syncInvoiceCommissionSafe: jest.fn(async () => {
        if (failAfterClaim) {
          failAfterClaim = false;
          throw new Error("injected failure after the claim");
        }
      }),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InvoicesService,
        CustomersService,
        {
          provide: SellingRestrictionsService,
          useValue: { assertLinesSellable: jest.fn().mockResolvedValue(undefined) },
        },
        { provide: PrismaService, useValue: prisma },
        { provide: RouteFlowGateway, useValue: { emitInvoiceUpdated: jest.fn() } },
        { provide: EmailService, useValue: { sendInvoice: jest.fn(), send: jest.fn() } },
        { provide: InvoicePdfService, useValue: { getOrGenerate: jest.fn() } },
        {
          provide: SystemConfigService,
          useValue: { get: jest.fn(), getAll: jest.fn().mockResolvedValue({}), set: jest.fn() },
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
          useValue: { autoApplyOldestCreditsInTx: jest.fn().mockResolvedValue({ applied: 0 }) },
        },
        { provide: MessagingService, useValue: { notify: jest.fn(), notifyEvent: jest.fn() } },
        { provide: StorageService, useValue: { upload: jest.fn(), presignedUrl: jest.fn() } },
        { provide: EntitlementAuthority, useValue: { can: jest.fn().mockResolvedValue(false) } },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
        { provide: CommissionEngineService, useValue: commission },
        { provide: NumberingService, useValue: { reserveNext: jest.fn() } },
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue(null) } },
        { provide: MeterService, useValue: { read: jest.fn() } },
        { provide: PlanCatalogService, useValue: { getPublishedVersion: jest.fn() } },
      ],
    }).compile();
    invoices = module.get(InvoicesService);
    customers = module.get(CustomersService);

    installLedger();
    prisma.paymentCounter.upsert.mockResolvedValue({ id: "tenant-a", next: 3 });
    prisma.invoice.findFirst.mockResolvedValue({
      id: "inv-1",
      status: InvoiceStatus.SENT,
      total: 100,
      dueDate: null,
      payments: [],
    });
    prisma.invoice.findUnique.mockResolvedValue({
      id: "inv-1",
      status: InvoiceStatus.SENT,
      total: 100,
      dueDate: null,
      payments: [],
    });
    prisma.invoice.update.mockResolvedValue({
      id: "inv-1",
      invoiceNumber: "INV-0001",
      customerId: "cust-1",
      total: 100,
      status: InvoiceStatus.PARTIAL,
      payments: [],
    });
    prisma.customer.findUnique.mockResolvedValue({ id: "cust-1" });
  });

  const standalone = (over: Record<string, unknown> = {}) =>
    ({
      customerId: "cust-1",
      totalAmount: 150,
      method: "CASH",
      reference: "receipt 7",
      paidAt: "2026-10-20",
      allocations: [{ invoiceId: "inv-1", amount: 100 }],
      ...over,
    }) as any;
  const keyed = (key: string, extra: Record<string, unknown> = {}) =>
    ({ actor: null, idempotencyKey: key, ...extra }) as any;

  describe("POST /invoices/payments/record (recordStandalonePayment)", () => {
    it("(a) two identical submits with the same key record ONE payment set; the second is replayed with the same paymentGroupId", async () => {
      const first: any = await invoices.recordStandalonePayment(standalone(), {
        by: TEST_RECORDER,
        source: "STAFF_ALLOCATION",
        allocationCheck: "SEEN_MATCHES",
        ...keyed("key-a"),
      });
      const second: any = await invoices.recordStandalonePayment(standalone(), {
        by: TEST_RECORDER,
        source: "STAFF_ALLOCATION",
        allocationCheck: "SEEN_MATCHES",
        ...keyed("key-a"),
      });

      const { pays, advs } = committed();
      expect({ payments: pays.length, advances: advs.length }).toEqual({
        payments: 1,
        advances: 1,
      });
      expect(second.replayed).toBe(true);
      expect(second.paymentGroupId).toBe(first.paymentGroupId);
      expect(second.payments.map((p: any) => p.id)).toEqual(first.payments.map((p: any) => p.id));
      expect(second.excess).toBe(50);
      expect(first.replayed).toBeUndefined();
      // The stored key row names the group and the excess advance.
      expect(ledger.keys).toHaveLength(1);
      expect(ledger.keys[0]).toMatchObject({
        scope: "STANDALONE_PAYMENT",
        paymentGroupId: first.paymentGroupId,
        advancePaymentId: advs[0].id,
      });
    });

    it("(c) the same key with a different amount is 409 IDEMPOTENCY_KEY_CONFLICT and writes nothing", async () => {
      await invoices.recordStandalonePayment(standalone(), {
        by: TEST_RECORDER,
        source: "STAFF_ALLOCATION",
        allocationCheck: "SEEN_MATCHES",
        ...keyed("key-c"),
      });
      const before = committed();

      const err: any = await invoices
        .recordStandalonePayment(standalone({ totalAmount: 160 }), {
          by: TEST_RECORDER,
          source: "STAFF_ALLOCATION",
          allocationCheck: "SEEN_MATCHES",
          ...keyed("key-c"),
        })
        .catch((e) => e);

      expect(err?.getStatus?.()).toBe(409);
      expect(err.getResponse()).toMatchObject({ code: CONFLICT });
      expect(committed().pays).toHaveLength(before.pays.length);
      expect(committed().advs).toHaveLength(before.advs.length);
    });

    it("(c) the same key saved as DRAFT then recorded as PAID is 409 IDEMPOTENCY_KEY_CONFLICT and writes nothing", async () => {
      await invoices.recordStandalonePayment(standalone({ status: "DRAFT", totalAmount: 100 }), {
        by: TEST_RECORDER,
        source: "STAFF_ALLOCATION",
        allocationCheck: "SEEN_MATCHES",
        ...keyed("key-status"),
      });
      const before = committed();

      const err: any = await invoices
        .recordStandalonePayment(standalone({ status: "PAID", totalAmount: 100 }), {
          by: TEST_RECORDER,
          source: "STAFF_ALLOCATION",
          allocationCheck: "SEEN_MATCHES",
          ...keyed("key-status"),
        })
        .catch((e) => e);

      expect(err?.getStatus?.()).toBe(409);
      expect(err.getResponse()).toMatchObject({ code: CONFLICT });
      expect(committed()).toEqual(before);
      // A pure retry of the same status still replays.
      const again: any = await invoices.recordStandalonePayment(
        standalone({ status: "DRAFT", totalAmount: 100 }),
        {
          by: TEST_RECORDER,
          source: "STAFF_ALLOCATION",
          allocationCheck: "SEEN_MATCHES",
          ...keyed("key-status"),
        },
      );
      expect(again.replayed).toBe(true);
    });

    it("(c) the same key with a different bank date or bank charges is 409 and writes nothing", async () => {
      await invoices.recordStandalonePayment(standalone(), {
        by: TEST_RECORDER,
        source: "STAFF_ALLOCATION",
        allocationCheck: "SEEN_MATCHES",
        ...keyed("key-bank"),
      });
      for (const over of [{ settledAt: "2026-10-25" }, { bankCharges: 2.5 }]) {
        const err: any = await invoices
          .recordStandalonePayment(standalone(over), {
            by: TEST_RECORDER,
            source: "STAFF_ALLOCATION",
            allocationCheck: "SEEN_MATCHES",
            ...keyed("key-bank"),
          })
          .catch((e) => e);
        expect(err?.getStatus?.()).toBe(409);
      }
      expect(committed().pays).toHaveLength(1);
    });

    it("(c) the same key on a different writer (scope) is 409 IDEMPOTENCY_KEY_CONFLICT and writes nothing", async () => {
      await invoices.recordStandalonePayment(standalone(), {
        by: TEST_RECORDER,
        source: "STAFF_ALLOCATION",
        allocationCheck: "SEEN_MATCHES",
        ...keyed("key-scope"),
      });
      const before = committed();

      // `as any`: master's createAdvancePayment takes no third argument (and ignores it).
      const err: any = await (customers as any)
        .createAdvancePayment(
          "cust-1",
          { amount: 150, method: "CASH", reference: "receipt 7" },
          TEST_RECORDER,
          { idempotencyKey: "key-scope" },
        )
        .catch((e: unknown) => e);

      expect(err?.getStatus?.()).toBe(409);
      expect(err.getResponse()).toMatchObject({ code: CONFLICT });
      expect(committed()).toEqual(before);
    });

    it("(c) allocation order and sub-cent noise do not change the request: a reordered retry replays", async () => {
      prisma.invoice.findFirst.mockImplementation(async (a: any) => ({
        id: a.where.id,
        status: InvoiceStatus.SENT,
        total: 100,
        dueDate: null,
        payments: [],
      }));
      const allocs = [
        { invoiceId: "inv-1", amount: 40 },
        { invoiceId: "inv-2", amount: 60 },
      ];
      await invoices.recordStandalonePayment(
        standalone({ totalAmount: 100, allocations: allocs }),
        {
          by: TEST_RECORDER,
          source: "STAFF_ALLOCATION",
          allocationCheck: "SEEN_MATCHES",
          ...keyed("key-order"),
        },
      );
      const again: any = await invoices.recordStandalonePayment(
        standalone({ totalAmount: 100.001, allocations: [...allocs].reverse() }),
        {
          by: TEST_RECORDER,
          source: "STAFF_ALLOCATION",
          allocationCheck: "SEEN_MATCHES",
          ...keyed("key-order"),
        },
      );
      expect(again.replayed).toBe(true);
      expect(committed().pays).toHaveLength(2);
    });

    it("(d) a throw after the claim commits NO key; a retry with the same key then records exactly once", async () => {
      failAfterClaim = true;
      await expect(
        invoices.recordStandalonePayment(standalone(), {
          by: TEST_RECORDER,
          source: "STAFF_ALLOCATION",
          allocationCheck: "SEEN_MATCHES",
          ...keyed("key-d"),
        }),
      ).rejects.toThrow("injected failure after the claim");
      expect({ keys: ledger.keys.length, ...committed() }).toEqual({
        keys: 0,
        pays: [],
        advs: [],
      });

      const retry: any = await invoices.recordStandalonePayment(standalone(), {
        by: TEST_RECORDER,
        source: "STAFF_ALLOCATION",
        allocationCheck: "SEEN_MATCHES",
        ...keyed("key-d"),
      });
      expect(retry.replayed).toBeUndefined();
      expect(committed().pays).toHaveLength(1);
      expect(ledger.keys).toHaveLength(1);
    });

    it("(e) a replay after the payment was voided returns the stored result with the CURRENT status and writes nothing", async () => {
      const first: any = await invoices.recordStandalonePayment(standalone(), {
        by: TEST_RECORDER,
        source: "STAFF_ALLOCATION",
        allocationCheck: "SEEN_MATCHES",
        ...keyed("key-e"),
      });
      ledger.pays[0].status = "VOID"; // the office voided it after the first response
      const writesBefore = prisma.invoicePayment.create.mock.calls.length;
      const raw = (prisma as any).$rawSpy;
      const claimsBefore = raw.$queryRaw.mock.calls.length;
      const settlesBefore = raw.$executeRaw.mock.calls.length;

      const replay: any = await invoices.recordStandalonePayment(standalone(), {
        by: TEST_RECORDER,
        source: "STAFF_ALLOCATION",
        allocationCheck: "SEEN_MATCHES",
        ...keyed("key-e"),
      });

      expect(replay.replayed).toBe(true);
      expect(replay.paymentGroupId).toBe(first.paymentGroupId);
      expect(replay.payments[0].status).toBe("VOID");
      expect(first.payments[0].status).toBe("PAID");
      expect(prisma.invoicePayment.create.mock.calls.length).toBe(writesBefore);
      expect(raw.$queryRaw.mock.calls.length).toBe(claimsBefore);
      expect(raw.$executeRaw.mock.calls.length).toBe(settlesBefore);
    });

    it("(b, unit) a claim lost to a duplicate that committed after the pre-read replays the winner and writes no money", async () => {
      const winner: any = await invoices.recordStandalonePayment(standalone(), {
        by: TEST_RECORDER,
        source: "STAFF_ALLOCATION",
        allocationCheck: "SEEN_MATCHES",
        ...keyed("key-race"),
      });
      const keyStore = prisma.forTenant().paymentIdempotencyKey;
      keyStore.findFirst.mockResolvedValueOnce(null); // the pre-read ran before the winner committed
      const writesBefore = prisma.invoicePayment.create.mock.calls.length;

      const loser: any = await invoices.recordStandalonePayment(standalone(), {
        by: TEST_RECORDER,
        source: "STAFF_ALLOCATION",
        allocationCheck: "SEEN_MATCHES",
        ...keyed("key-race"),
      });

      expect(loser.replayed).toBe(true);
      expect(loser.paymentGroupId).toBe(winner.paymentGroupId);
      expect(prisma.invoicePayment.create.mock.calls.length).toBe(writesBefore);
      expect(committed().pays).toHaveLength(1);
    });

    it("(f) no key: behaviour is identical to today (no claim, no key row, the same response shape)", async () => {
      const a: any = await invoices.recordStandalonePayment(standalone(), {
        by: TEST_RECORDER,
        source: "STAFF_ALLOCATION",
        allocationCheck: "SEEN_MATCHES",
        actor: null,
      });
      const b: any = await invoices.recordStandalonePayment(standalone(), {
        by: TEST_RECORDER,
        source: "STAFF_ALLOCATION",
        allocationCheck: "SEEN_MATCHES",
        actor: null,
      });

      expect(committed().pays).toHaveLength(2);
      expect(ledger.keys).toHaveLength(0);
      const raw = (prisma as any).$rawSpy;
      const claims = raw.$queryRaw.mock.calls.filter(([s]: any[]) =>
        sqlOf(s).includes("PaymentIdempotencyKey"),
      );
      expect(claims).toHaveLength(0);
      expect(Object.keys(a).sort()).toEqual(["excess", "paymentGroupId", "payments"]);
      expect(b.paymentGroupId).not.toBe(a.paymentGroupId);
    });

    it("(g) the same key in two tenants gives two independent payments", async () => {
      tenant = "tenant-a";
      const a: any = await invoices.recordStandalonePayment(standalone(), {
        by: TEST_RECORDER,
        source: "STAFF_ALLOCATION",
        allocationCheck: "SEEN_MATCHES",
        ...keyed("shared-key"),
      });
      tenant = "tenant-b";
      const b: any = await invoices.recordStandalonePayment(standalone(), {
        by: TEST_RECORDER,
        source: "STAFF_ALLOCATION",
        allocationCheck: "SEEN_MATCHES",
        ...keyed("shared-key"),
      });

      expect(b.replayed).toBeUndefined();
      expect(b.paymentGroupId).not.toBe(a.paymentGroupId);
      expect(ledger.pays.filter((p) => p.tenantId === "tenant-a")).toHaveLength(1);
      expect(ledger.pays.filter((p) => p.tenantId === "tenant-b")).toHaveLength(1);
      expect(ledger.keys.map((k) => k.tenantId).sort()).toEqual(["tenant-a", "tenant-b"]);
    });
  });

  describe("POST /invoices/:id/payments (recordPayment)", () => {
    const dto = (amount = 40) => ({ amount, method: "CASH", reference: "chq 1" }) as any;

    it("(a) two identical submits with the same key record ONE payment; the second is replayed", async () => {
      const first: any = await invoices.recordPayment("inv-1", dto(), {
        ...keyed("inv-key"),
        by: TEST_RECORDER,
      });
      const second: any = await invoices.recordPayment("inv-1", dto(), {
        ...keyed("inv-key"),
        by: TEST_RECORDER,
      });

      expect(committed().pays).toHaveLength(1);
      expect(second.replayed).toBe(true);
      expect(second.createdPaymentId).toBe(first.createdPaymentId);
    });

    it("(c) the same key with a different amount is 409 IDEMPOTENCY_KEY_CONFLICT and writes nothing", async () => {
      await invoices.recordPayment("inv-1", dto(40), { ...keyed("inv-key-c"), by: TEST_RECORDER });
      const err: any = await invoices
        .recordPayment("inv-1", dto(41), { ...keyed("inv-key-c"), by: TEST_RECORDER })
        .catch((e) => e);
      expect(err?.getStatus?.()).toBe(409);
      expect(err.getResponse()).toMatchObject({ code: CONFLICT });
      expect(committed().pays).toHaveLength(1);
    });

    it("(c) the same key saved as DRAFT then recorded as PAID is 409 and writes nothing", async () => {
      await invoices.recordPayment(
        "inv-1",
        { ...dto(), status: "DRAFT" },
        { ...keyed("inv-key-s"), by: TEST_RECORDER },
      );
      const err: any = await invoices
        .recordPayment(
          "inv-1",
          { ...dto(), status: "PAID" },
          { ...keyed("inv-key-s"), by: TEST_RECORDER },
        )
        .catch((e) => e);
      expect(err?.getStatus?.()).toBe(409);
      expect(committed().pays).toHaveLength(1);
    });

    it("(f) no key: two calls record two payments, as today", async () => {
      await invoices.recordPayment("inv-1", dto(), { by: TEST_RECORDER });
      await invoices.recordPayment("inv-1", dto(), { by: TEST_RECORDER });
      expect(committed().pays).toHaveLength(2);
      expect(ledger.keys).toHaveLength(0);
    });
  });

  describe("POST /customers/:id/advance-payments (createAdvancePayment)", () => {
    const dto = (amount = 75) => ({ amount, method: "CASH" as PaymentMethod, reference: "adv 1" });
    const call = (amount: number, key?: string) =>
      key
        ? (customers as any).createAdvancePayment("cust-1", dto(amount), TEST_RECORDER, {
            idempotencyKey: key,
          })
        : customers.createAdvancePayment("cust-1", dto(amount), TEST_RECORDER);

    it("(a) two identical submits with the same key record ONE advance; the second is replayed with its current balance", async () => {
      const first: any = await call(75, "adv-key");
      ledger.advs[0].balance = 25; // 50 of it was applied since
      const second: any = await call(75, "adv-key");

      expect(committed().advs).toHaveLength(1);
      expect(second.replayed).toBe(true);
      expect(second.id).toBe(first.id);
      expect(second.balance).toBe(25);
      expect(ledger.keys[0]).toMatchObject({
        scope: "ADVANCE_PAYMENT",
        advancePaymentId: first.id,
      });
    });

    it("(c) the same key with a different amount is 409 and writes nothing", async () => {
      await call(75, "adv-key-c");
      const err: any = await call(80, "adv-key-c").catch((e: unknown) => e);
      expect(err?.getStatus?.()).toBe(409);
      expect(committed().advs).toHaveLength(1);
    });

    it("(f) no key: two calls record two advances, as today", async () => {
      await call(75);
      await call(75);
      expect(committed().advs).toHaveLength(2);
      expect(ledger.keys).toHaveLength(0);
    });
  });
  describe("SA-824 race ruling: the key row's state (CLAIMED -> COMPLETED; TOMBSTONED refuses)", () => {
    const RESOLVED = "PAYMENT_KEY_RESOLVED";
    const IN_FLIGHT = "PAYMENT_KEY_IN_FLIGHT";
    const RESOLVED_COPY =
      "This payment attempt was cancelled — nothing was charged. Start a new payment.";
    const tombstone = (key: string, tenantId = "tenant-a"): KeyRow => ({
      id: `tomb-${key}`,
      tenantId,
      key,
      scope: null,
      requestHash: null,
      result: {},
      state: "TOMBSTONED",
    });

    it("the claim inserts CLAIMED and the settle marks the row COMPLETED in the same transaction", async () => {
      const raw = (prisma as any).$rawSpy;
      let claimedState: string | undefined;
      const settle = raw.$executeRaw.getMockImplementation();
      raw.$executeRaw.mockImplementation(async (strings: TemplateStringsArray, ...v: any[]) => {
        if (sqlOf(strings).includes('UPDATE "PaymentIdempotencyKey"')) {
          claimedState = stage!.keys[0]?.state; // what the claim wrote, before the settle runs
        }
        return settle(strings, ...v);
      });
      await invoices.recordStandalonePayment(standalone(), {
        by: TEST_RECORDER,
        source: "STAFF_ALLOCATION",
        allocationCheck: "SEEN_MATCHES",
        ...keyed("key-state"),
      });
      expect(claimedState).toBe("CLAIMED");
      expect(ledger.keys.map((k) => k.state)).toEqual(["COMPLETED"]);
    });

    it.each([
      [
        "recordStandalonePayment",
        () =>
          invoices.recordStandalonePayment(standalone(), {
            by: TEST_RECORDER,
            source: "STAFF_ALLOCATION",
            allocationCheck: "SEEN_MATCHES",
            ...keyed("k-t"),
          }),
      ],
      [
        "recordPayment",
        () =>
          invoices.recordPayment(
            "inv-1",
            { amount: 40, method: "CASH", reference: "chq 1" } as any,
            { ...keyed("k-t"), by: TEST_RECORDER },
          ),
      ],
      [
        "createAdvancePayment",
        () =>
          (customers as any).createAdvancePayment(
            "cust-1",
            { amount: 75, method: "CASH", reference: "adv 1" },
            TEST_RECORDER,
            { idempotencyKey: "k-t" },
          ),
      ],
    ])(
      "%s on a TOMBSTONED key: 409 PAYMENT_KEY_RESOLVED with the fixed copy, 0 payments, no claim",
      async (_name, call) => {
        ledger.keys.push(tombstone("k-t"));
        const raw = (prisma as any).$rawSpy;
        const err: any = await (call as () => Promise<unknown>)().catch((e: unknown) => e);
        expect(err?.getStatus?.()).toBe(409);
        expect(err.getResponse()).toMatchObject({ code: RESOLVED, message: RESOLVED_COPY });
        expect(committed()).toEqual({ pays: [], advs: [] });
        expect(raw.$queryRaw).not.toHaveBeenCalled();
        expect(ledger.keys.map((k) => k.state)).toEqual(["TOMBSTONED"]);
      },
    );

    it("a claim lost to a tombstone committed after the pre-read: 409 PAYMENT_KEY_RESOLVED, no money", async () => {
      ledger.keys.push(tombstone("k-late"));
      const keyStore = prisma.forTenant().paymentIdempotencyKey;
      keyStore.findFirst.mockResolvedValueOnce(null); // the pre-read ran before the resolve committed
      const err: any = await invoices
        .recordStandalonePayment(standalone(), {
          by: TEST_RECORDER,
          source: "STAFF_ALLOCATION",
          allocationCheck: "SEEN_MATCHES",
          ...keyed("k-late"),
        })
        .catch((e) => e);
      expect(err.getResponse()).toMatchObject({ code: RESOLVED });
      expect(committed()).toEqual({ pays: [], advs: [] });
    });

    it("another tenant's tombstone never refuses this tenant's payment", async () => {
      ledger.keys.push(tombstone("k-x", "tenant-b"));
      const out: any = await invoices.recordStandalonePayment(standalone(), {
        by: TEST_RECORDER,
        source: "STAFF_ALLOCATION",
        allocationCheck: "SEEN_MATCHES",
        ...keyed("k-x"),
      });
      expect(out.replayed).toBeUndefined();
      expect(committed().pays).toHaveLength(1);
    });

    it("a committed CLAIMED row: the same request is 409 PAYMENT_KEY_IN_FLIGHT, a different one keeps 409 IDEMPOTENCY_KEY_CONFLICT", async () => {
      await invoices.recordStandalonePayment(standalone(), {
        by: TEST_RECORDER,
        source: "STAFF_ALLOCATION",
        allocationCheck: "SEEN_MATCHES",
        ...keyed("k-c"),
      });
      ledger.keys[0].state = "CLAIMED"; // never settled (defence in depth: no writer commits this)
      const same: any = await invoices
        .recordStandalonePayment(standalone(), {
          by: TEST_RECORDER,
          source: "STAFF_ALLOCATION",
          allocationCheck: "SEEN_MATCHES",
          ...keyed("k-c"),
        })
        .catch((e) => e);
      expect(same.getResponse()).toMatchObject({ code: IN_FLIGHT });
      const other: any = await invoices
        .recordStandalonePayment(standalone({ totalAmount: 160 }), {
          by: TEST_RECORDER,
          source: "STAFF_ALLOCATION",
          allocationCheck: "SEEN_MATCHES",
          ...keyed("k-c"),
        })
        .catch((e) => e);
      expect(other.getResponse()).toMatchObject({ code: CONFLICT });
      expect(committed().pays).toHaveLength(1);
    });
  });
});
