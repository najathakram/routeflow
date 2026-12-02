/**
 * W-1473 follow-up (plan-w1504 on #4885), RED-FIRST SPEC ONLY: a final payment row (VOID, or a bounced CHECK, which is
 * VOID with checkStatus BOUNCED) must keep its money fields. `updatePayment` may change only its notes there, and the
 * image stays attachable; amount, method and paidAt are frozen. The source fix waits for its own PR.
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
  async function seed(label: string, kind: Kind) {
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
      } as any,
    });
    const asTenant = <T>(fn: () => Promise<T>) => tenantCtx.run(tenant.id, fn);
    return { invoiceId: invoice.id, paymentId: row.id, method: row.method as string, asTenant };
  }

  async function snapshot(id: string): Promise<Snapshot> {
    const r = await prisma.invoicePayment.findUniqueOrThrow({ where: { id } });
    return {
      status: r.status,
      method: r.method,
      checkStatus: r.checkStatus,
      amount: Number(r.amount),
      paidAt: r.paidAt ? r.paidAt.toISOString() : null,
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
});
