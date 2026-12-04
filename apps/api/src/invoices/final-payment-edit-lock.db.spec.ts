/**
 * W-1473 follow-up (plan-w1504 on #4885), B1618: a final payment row (VOID, or a bounced CHECK, which is VOID with
 * checkStatus BOUNCED) must keep its money fields. `updatePayment` may change only its notes there, and the image stays
 * attachable (its own route, outside the lock); amount, method and paidAt are frozen.
 *
 * Each red case edits ONE money field and keeps the row VOID, so the refusal it pins is the field lock, not C6's
 * reopen refusal (PAYMENT_BOUNCED_FINAL). The expectation is "refused, row unchanged"; the fix chooses the code.
 *
 * SAFETY: throwaway `qa-finlock-<run>-<n>-<label>` tenants only (`assertTestTenant`); `afterAll` deletes what it made.
 */

jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({
  compressDocument: jest
    .fn()
    .mockResolvedValue({ buffer: Buffer.from("x"), ext: "jpg", mimeType: "image/jpeg" }),
}));

import { Test } from "@nestjs/testing";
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
import { _resetLockPoolForTests } from "../common/db-locks";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { TILL_ADMIN } from "../testing/till-user";

// eslint-disable-next-line @typescript-eslint/no-var-requires
import { uploadPaymentImage } from "./payment-image";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN_SUFFIX = randomUUID().slice(0, 8);
let tenantSeq = 0;
function freshTenantSlug(label: string): string {
  tenantSeq += 1;
  return assertTestTenant(
    `qa-finlock-${RUN_SUFFIX}-${tenantSeq}-${label}`,
    "final-payment-edit-lock.db.spec.ts",
  );
}

/** One InvoicesService on its OWN PrismaService (its own pool = its own connections). */
async function buildInvoices(prisma: PrismaService, tenantCtx: TenantContextService) {
  const module = await Test.createTestingModule({
    providers: [
      InvoicesService,
      NumberingService,
      {
        provide: SellingRestrictionsService,
        useValue: { assertLinesSellable: jest.fn().mockResolvedValue(undefined) },
      },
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
  return module.get(InvoicesService);
}

const status = (e: any) => (typeof e?.getStatus === "function" ? e.getStatus() : "ok");

/** The stored money fields of a payment row, plus its notes and image key. */
type Snapshot = {
  status: string;
  method: string;
  checkStatus: string | null;
  amount: number;
  paidAt: string | null;
  settledAt: string | null;
  reference: string | null;
  bankCharges: number | null;
  notes: string | null;
  imageKey: string | null;
};

describeDb("W-1473 follow-up: a final payment keeps its money fields — real Postgres", () => {
  let tenantCtx: TenantContextService;
  let prisma: PrismaService;
  let invoices: InvoicesService;
  const createdTenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    invoices = await buildInvoices(prisma, tenantCtx);
  });

  afterAll(async () => {
    for (const tenantId of createdTenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await cleanupTenant(tenantId).catch(() => undefined);
    }
    await prisma?.$disconnect();
    await _resetLockPoolForTests(); // the payment-ref lock pool, or jest never exits
  });

  async function cleanupTenant(tenantId: string): Promise<void> {
    await prisma.auditLog.deleteMany({ where: { tenantId } });
    await prisma.paymentIdempotencyKey.deleteMany({ where: { tenantId } });
    await prisma.invoicePayment.deleteMany({ where: { invoice: { tenantId } } });
    await prisma.invoice.deleteMany({ where: { tenantId } });
    await prisma.paymentCounter.deleteMany({ where: { id: tenantId } });
    await prisma.customer.deleteMany({ where: { tenantId } });
    await prisma.user.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
  }

  type Kind = "void" | "bounced";

  /** A tenant, one customer, one SENT $100 invoice, and one final $100 row of the given kind dated 2026-10-01. */
  async function seed(label: string, kind: Kind, extra: Record<string, unknown> = {}) {
    const slug = freshTenantSlug(label);
    const tenant = await prisma.tenant.create({ data: { slug, name: `Finlock ${slug}` } });
    createdTenantIds.push(tenant.id);
    const buyer = await prisma.user.create({
      data: {
        email: `a-${tenant.id}@example.invalid`,
        username: `a-${tenant.id}`,
        role: "CUSTOMER",
        tenantId: tenant.id,
      },
    });
    const customer = await prisma.customer.create({
      data: {
        userId: buyer.id,
        businessName: "Finlock a",
        contactName: "Finlock a",
        tenantId: tenant.id,
      },
    });
    const invoice = await prisma.invoice.create({
      data: {
        tenantId: tenant.id,
        customerId: customer.id,
        invoiceNumber: `INV-FINLOCK-${randomUUID().slice(0, 8)}`,
        status: "SENT",
        subtotal: 100,
        total: 100,
      },
    });
    const row = await prisma.invoicePayment.create({
      data: {
        invoiceId: invoice.id,
        tenantId: tenant.id,
        amount: 100,
        method: kind === "bounced" ? "CHECK" : "CASH",
        checkStatus: kind === "bounced" ? "BOUNCED" : null,
        status: "VOID",
        paidAt: new Date("2026-10-01T12:00:00Z"),
        ...extra,
      } as any,
    });
    const asTenant = <T>(fn: () => Promise<T>) => tenantCtx.run(tenant.id, fn);
    return {
      tenantId: tenant.id,
      invoiceId: invoice.id,
      paymentId: row.id,
      method: row.method as string,
      asTenant,
    };
  }

  async function snapshot(id: string): Promise<Snapshot> {
    const r = await prisma.invoicePayment.findUniqueOrThrow({ where: { id } });
    return {
      status: r.status,
      method: r.method,
      checkStatus: r.checkStatus,
      amount: Number(r.amount),
      paidAt: r.paidAt ? r.paidAt.toISOString() : null,
      settledAt: r.settledAt ? r.settledAt.toISOString() : null,
      reference: r.reference,
      bankCharges: r.bankCharges === null ? null : Number(r.bankCharges),
      notes: r.notes,
      imageKey: r.imageKey,
    };
  }

  const edit = (s: Awaited<ReturnType<typeof seed>>, dto: Record<string, unknown>) =>
    s
      .asTenant(() =>
        invoices.updatePayment(s.invoiceId, s.paymentId, dto as any, { user: TILL_ADMIN }),
      )
      .then(
        () => "ok",
        (e) => status(e),
      );

  /** One money field changed at a time; the row stays VOID. */
  const MONEY_EDITS: [string, (method: string) => Record<string, unknown>][] = [
    ["amount 100 -> 60", (method) => ({ amount: 60, method, status: "VOID" })],
    ["method -> ZELLE", () => ({ amount: 100, method: "ZELLE", status: "VOID" })],
    [
      "paidAt 2026-10-01 -> 2026-09-15",
      (method) => ({ amount: 100, method, paidAt: "2026-09-15", status: "VOID" }),
    ],
  ];

  const CASES: [Kind, string, (method: string) => Record<string, unknown>][] = (
    ["void", "bounced"] as Kind[]
  ).flatMap((kind) =>
    MONEY_EDITS.map(([name, dto]) => [kind, name, dto] as [Kind, string, typeof dto]),
  );

  it.each(CASES)(
    "a %s row: updatePayment with %s is refused and the row is unchanged",
    async (kind, name, dto) => {
      const s = await seed(`${kind}-${name.split(" ")[0]}`, kind);
      const before = await snapshot(s.paymentId);
      const outcome = await edit(s, dto(s.method));
      const after = await snapshot(s.paymentId);
      expect({ refused: outcome !== "ok", outcome, after }).toEqual({
        refused: true,
        outcome: expect.anything(),
        after: before,
      });
    },
    60_000,
  );

  it.each(["void", "bounced"] as Kind[])(
    "control: a %s row still takes a notes edit (money fields unchanged) and an image",
    async (kind) => {
      const s = await seed(`${kind}-ctl`, kind);
      const before = await snapshot(s.paymentId);

      expect(await edit(s, { amount: 100, method: s.method, status: "VOID", notes: "NSF" })).toBe(
        "ok",
      );
      expect(await snapshot(s.paymentId)).toEqual({ ...before, notes: "NSF" });

      const storage = {
        upload: jest.fn().mockResolvedValue(undefined),
        presignedUrl: jest.fn().mockResolvedValue("https://example.com/p.jpg"),
      };
      await s.asTenant(() =>
        uploadPaymentImage(
          { prisma, storage: storage as any },
          s.paymentId,
          Buffer.from("img"),
          "slip.jpg",
          "image/jpeg",
        ),
      );
      expect(await snapshot(s.paymentId)).toEqual({
        ...before,
        notes: "NSF",
        imageKey: `payments/${s.paymentId}/image.jpg`,
      });
    },
    60_000,
  );

  /**
   * B1618 (plan-autopay Lens ruling): a VOID row's money and identity fields are frozen, whatever the target status.
   * A change (against the stored value: money rounded on both sides, dates at the tenant day) is 409
   * PAYMENT_VOID_LOCKED with no write and no audit row. C6 (PAYMENT_BOUNCED_FINAL) is checked first; notes stay
   * editable and a reopen with the stored figures still passes.
   */
  describe("B1618: PAYMENT_VOID_LOCKED", () => {
    const attempt = (s: Awaited<ReturnType<typeof seed>>, dto: Record<string, unknown>) =>
      s
        .asTenant(() =>
          invoices.updatePayment(s.invoiceId, s.paymentId, dto as any, { user: TILL_ADMIN }),
        )
        .then(
          () => ({ outcome: "ok" as unknown, code: null as unknown }),
          (e) => ({ outcome: status(e), code: e?.getResponse?.()?.code ?? null }),
        );
    const audits = (tenantId: string) => prisma.auditLog.count({ where: { tenantId } });

    /** A VOID CASH $100 row carrying a reference and a bank date, both at 12:00Z on 2026-10-01. */
    const STORED = {
      reference: "REF-1",
      settledAt: new Date("2026-10-01T12:00:00Z"),
    };
    const same = (method: string) => ({ amount: 100, method, status: "VOID" });

    const REFUSED: [string, Kind, (method: string) => Record<string, unknown>][] = [
      ["T1 amount 100 -> 80", "void", (m) => ({ ...same(m), amount: 80 })],
      ["T2 method -> ZELLE", "void", (m) => ({ ...same(m), method: "ZELLE" })],
      ["T3 reference -> REF-2", "void", (m) => ({ ...same(m), reference: "REF-2" })],
      ["T3b reference cleared", "void", (m) => ({ ...same(m), reference: null })],
      ["T4 paidAt to another day", "void", (m) => ({ ...same(m), paidAt: "2026-09-15" })],
      ["T4b settledAt to another day", "void", (m) => ({ ...same(m), settledAt: "2026-10-05" })],
      ["T4c settledAt cleared", "void", (m) => ({ ...same(m), settledAt: null })],
      ["T5 bankCharges -> 5", "void", (m) => ({ ...same(m), bankCharges: 5 })],
      ["T6 reopen VOID -> PAID at 60", "void", (m) => ({ ...same(m), amount: 60, status: "PAID" })],
      ["T7 bounced, stays VOID, amount 60", "bounced", (m) => ({ ...same(m), amount: 60 })],
      [
        "T7b bounced, stays VOID, method -> ZELLE",
        "bounced",
        (m) => ({ ...same(m), method: "ZELLE" }),
      ],
      [
        "T7c bounced, stays VOID, paidAt to another day",
        "bounced",
        (m) => ({ ...same(m), paidAt: "2026-09-15" }),
      ],
    ];

    it.each(REFUSED)(
      "%s: 409 PAYMENT_VOID_LOCKED, row unchanged, no audit row",
      async (name, kind, dto) => {
        const s = await seed(`vl-${name.split(" ")[0]}`, kind, STORED);
        const before = await snapshot(s.paymentId);
        const auditsBefore = await audits(s.tenantId);
        const got = await attempt(s, dto(s.method));
        expect({
          ...got,
          after: await snapshot(s.paymentId),
          audits: await audits(s.tenantId),
        }).toEqual({
          outcome: 409,
          code: "PAYMENT_VOID_LOCKED",
          after: before,
          audits: auditsBefore,
        });
      },
      60_000,
    );

    it("GUARD T8: a bounced row reopened to PAID at a new amount still answers PAYMENT_BOUNCED_FINAL", async () => {
      const s = await seed("vl-T8", "bounced", STORED);
      const before = await snapshot(s.paymentId);
      const got = await attempt(s, { ...same(s.method), amount: 60, status: "PAID" });
      expect({ ...got, after: await snapshot(s.paymentId) }).toEqual({
        outcome: 409,
        code: "PAYMENT_BOUNCED_FINAL",
        after: before,
      });
    }, 60_000);

    const PASSES: [string, Kind, (method: string) => Record<string, unknown>, Partial<Snapshot>][] =
      [
        ["GUARD T9 notes only", "void", (m) => ({ ...same(m), notes: "NSF" }), { notes: "NSF" }],
        [
          "GUARD T10 reopen with the stored figures",
          "void",
          (m) => ({
            ...same(m),
            reference: "REF-1",
            paidAt: "2026-10-01",
            settledAt: "2026-10-01",
            status: "PAID",
          }),
          { status: "PAID" },
        ],
        [
          "GUARD T11 100.004 rounds to the stored 100.00",
          "void",
          (m) => ({ ...same(m), amount: 100.004 }),
          {},
        ],
        [
          "GUARD T13 the same tenant day for paidAt and settledAt",
          "void",
          (m) => ({ ...same(m), paidAt: "2026-10-01", settledAt: "2026-10-01" }),
          {},
        ],
        [
          "GUARD bankCharges 0 against none stored",
          "void",
          (m) => ({ ...same(m), bankCharges: 0 }),
          {},
        ],
      ];

    it.each(PASSES)(
      "%s: accepted, only the named fields move",
      async (name, kind, dto, moved) => {
        const s = await seed(`vl-${name.split(" ")[1]}`, kind, STORED);
        const before = await snapshot(s.paymentId);
        expect(await attempt(s, dto(s.method))).toEqual({ outcome: "ok", code: null });
        expect(await snapshot(s.paymentId)).toEqual({ ...before, ...moved });
      },
      60_000,
    );

    it("GUARD T12: a PAID row still takes an amount and method edit", async () => {
      const s = await seed("vl-T12", "void", { ...STORED, status: "PAID" });
      const before = await snapshot(s.paymentId);
      expect(await attempt(s, { amount: 60, method: "ZELLE", status: "PAID" })).toEqual({
        outcome: "ok",
        code: null,
      });
      expect(await snapshot(s.paymentId)).toEqual({ ...before, amount: 60, method: "ZELLE" });
    }, 60_000);

    /**
     * B1618 Addendum 3: a stored VOID CHECK row's check details (number, date, bank) are locked like its money fields.
     * The lock compares exactly what the write would write (resolveCheckEdit against the stored row). The check-details
     * 400s (CHECK_REFERENCE_MISMATCH, an impossible check date) answer before any 409.
     */
    describe("Addendum 3: a VOID CHECK row's check details", () => {
      /** A VOID CHECK $100 row: number 1234 (also the reference), dated 2026-10-01, Acme Bank. */
      const CHECK_STORED = {
        method: "CHECK",
        reference: "1234",
        checkNumber: "1234",
        checkDate: new Date("2026-10-01T00:00:00Z"),
        bankName: "Acme Bank",
      };
      const check = (id: string) =>
        prisma.invoicePayment.findUniqueOrThrow({
          where: { id },
          select: { reference: true, checkNumber: true, checkDate: true, bankName: true },
        });
      const row = async (id: string) => ({ ...(await snapshot(id)), check: await check(id) });
      const sameCheck = { amount: 100, method: "CHECK", status: "VOID" };

      const LOCKED: [string, Kind, Record<string, unknown>][] = [
        ["T14 a new checkNumber", "void", { ...sameCheck, checkNumber: "5678" }],
        ["T14b a new checkDate", "void", { ...sameCheck, checkDate: "2026-10-05" }],
        ["T14c a new bankName", "void", { ...sameCheck, bankName: "Other Bank" }],
        [
          "T14d bounced, sent VOID, a new checkNumber",
          "bounced",
          { ...sameCheck, checkNumber: "5678" },
        ],
      ];

      it.each(LOCKED)(
        "%s: 409 PAYMENT_VOID_LOCKED, row unchanged, no audit row",
        async (name, kind, dto) => {
          const s = await seed(`a3-${name.split(" ")[0]}`, kind, CHECK_STORED);
          const before = await row(s.paymentId);
          const auditsBefore = await audits(s.tenantId);
          const got = await attempt(s, dto);
          expect({
            ...got,
            after: await row(s.paymentId),
            audits: await audits(s.tenantId),
          }).toEqual({
            outcome: 409,
            code: "PAYMENT_VOID_LOCKED",
            after: before,
            audits: auditsBefore,
          });
        },
        60_000,
      );

      const KEPT: [string, Record<string, unknown> | null, Record<string, unknown>][] = [
        [
          "GUARD T15 re-sending the stored check details",
          null,
          {
            ...sameCheck,
            reference: "1234",
            checkNumber: "1234",
            checkDate: "2026-10-01",
            bankName: "Acme Bank",
          },
        ],
        [
          "GUARD T15b a blank checkNumber with the stored reference",
          null,
          { ...sameCheck, checkNumber: "", reference: "1234" },
        ],
        [
          "GUARD a null bankName over none stored",
          { bankName: null },
          { ...sameCheck, bankName: null },
        ],
      ];

      it.each(KEPT)(
        "%s: accepted, the row is byte-equal",
        async (name, extra, dto) => {
          const s = await seed(`a3-${name.split(" ")[1]}`, "void", {
            ...CHECK_STORED,
            ...(extra ?? {}),
          });
          const before = await row(s.paymentId);
          expect(await attempt(s, dto)).toEqual({ outcome: "ok", code: null });
          expect(await row(s.paymentId)).toEqual(before);
        },
        60_000,
      );

      it("GUARD CHECK_REFERENCE_MISMATCH (400) answers before the lock", async () => {
        const s = await seed("a3-mismatch", "void", CHECK_STORED);
        const before = await row(s.paymentId);
        const got = await attempt(s, { ...sameCheck, checkNumber: "5678", reference: "9999" });
        expect({ ...got, after: await row(s.paymentId) }).toEqual({
          outcome: 400,
          code: "CHECK_REFERENCE_MISMATCH",
          after: before,
        });
      }, 60_000);
    });
  });
});
