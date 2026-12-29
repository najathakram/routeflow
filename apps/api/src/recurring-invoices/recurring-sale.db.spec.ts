/**
 * IF-1S.R PR 3 (money), real Postgres: the recurring run of an invoice-led business sells instead of only billing (the
 * decision record 2026-12-07, "PR 3"). A template that takes stock (`recurringSaleShape(...).takesStock`) runs as a SALE: a
 * draft invoice-first order, the draft invoice linked to the template, then the finalize (stock at the promote, delivered now,
 * ONE email). Every other template, and every tenant with the switch off, runs today's path unchanged.
 *
 * HOW EACH ROW GOES RED ON MASTER. Master has no sale path: a switched-on tenant's template still runs `invoicesService.create`
 * and writes no order. So each sale-path row asserts (1) the exact wrong value the record names (the master or naive value the
 * row must not show) and (2) the positive evidence the sale ran (an order under the claim-token key, the SALE rows, the
 * performer). The rows named "guard" (T3, G3, G4, T5, T17) are GREEN on master and must stay green on the build.
 * Entry points: only `generateInvoiceFromTemplate` (the cron's call; "Run now" is `runNow`) and the template reads, so the
 * file compiles on master and CI fails on VALUES, not on a missing symbol.
 *
 * Reason codes: PR 1 on master names the deposit reason `DEPOSIT` (record: `DEPOSIT_DEFAULT`); these rows read master's name.
 * Collected only by `jest.db.config.js` (`.db.spec.ts$`), CI-only on the laptop. SAFETY: throwaway `qa-if1sr3-<run>-<n>`
 * tenants approved by `assertTestTenant`; `afterAll` deletes exactly the rows this run created, per tenant id.
 */
// The cutover harness mocks @routeflow/pricing: it must be imported before anything that loads the package.
import { CUTOVER, underCutover } from "../common/testing/discount-cutover";

jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import { ConflictException } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { NotificationEvent } from "@prisma/client";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { describeDb } from "../common/testing/db-spec";
import { buildInvoiceLedHarness } from "../invoices/correction/testing/invoice-led-db-harness";
import { INVOICE_EDIT_MOVES_STOCK_KEY } from "../invoices/invoice-led";
import { InvoicesService } from "../invoices/invoices.service";
import { OrdersService } from "../orders/orders.service";
import { PrismaService } from "../prisma/prisma.service";
import { PolicyService } from "../policy/policy.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { FeatureConfigService } from "../billing/feature-config.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { NotificationsService } from "../notifications/notifications.service";
import { RecurringInvoicesService, RUN_SEND_FAILED_ERROR } from "./recurring-invoices.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let tenantSeq = 0;
/** The date every template starts due on; a "used date" is one a claim already advanced past. */
const FIRST_DUE = new Date("2026-07-01T00:00:00Z");

type ProductKey = "P12" | "P1" | "PB" | "PD";
interface LineDef {
  p: ProductKey | null; // null: an unlisted (custom charge) line
  qty: number;
  price: number;
  desc?: string;
  tax?: number; // a fraction; default the tenant's
  discount?: number; // a line discount (default none)
}
interface SeedOpts {
  on?: boolean; // the invoice-led switch (default on)
  email?: string | null; // the customer's mailbox (default one; null = none on file)
  deposit?: number; // customer default deposit percent
  exempt?: boolean;
  creditLimit?: number;
  taxPct?: string; // settings.taxRate, a percent string
  taxFraction?: number; // what the template lines carry as taxRate (default 0)
  stock?: number; // on hand per product (default 100)
  tenantNotes?: string; // the business default invoice notes
  collectAtOrder?: boolean; // invoice.depositCollectAtOrder
  defaultTerms?: string; // invoice.defaultTerms, the business's default payment terms
}
interface TemplateOpts {
  lines: LineDef[];
  autoSend?: boolean; // default true
  discount?: number;
  shippingFee?: number;
  notes?: string | null;
  terms?: string | null;
}

describeDb("IF-1S.R PR 3: the recurring sale, real Postgres", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  let recurring: RecurringInvoicesService;
  let policies: PolicyService;
  const createdTenantIds: string[] = [];

  async function cleanupTenant(tenantId: string): Promise<void> {
    const w = { where: { tenantId } };
    const p = h.prisma;
    await p.regulatedFiling.deleteMany(w);
    await p.regulatedSalesLedger.deleteMany(w);
    await p.auditLog.deleteMany(w);
    await p.buyerPaymentRequest.deleteMany(w);
    await p.creditNoteItem.deleteMany(w);
    await p.creditNote.deleteMany(w);
    await p.stockMovement.deleteMany(w);
    await p.returnItem.deleteMany(w);
    await p.return.deleteMany(w);
    await p.deliveryMutation.deleteMany(w);
    await p.invoicePayment.deleteMany(w);
    await p.invoiceItem.deleteMany(w);
    await p.invoice.deleteMany(w);
    await p.recurringInvoiceItem.deleteMany(w);
    await p.recurringInvoice.deleteMany(w);
    await p.orderReviewFlag.deleteMany(w);
    await p.orderRevision.deleteMany(w);
    await p.orderItem.deleteMany(w);
    await p.order.deleteMany(w);
    await p.numberingSequence.deleteMany(w);
    await p.customer.deleteMany(w);
    await p.product.deleteMany(w);
    await p.trackedCategory.deleteMany(w);
    await p.systemConfig.deleteMany(w);
    await p.policyValue.deleteMany(w);
    await p.tenantConfig.deleteMany(w);
    await p.user.deleteMany(w);
    await p.tenant.delete({ where: { id: tenantId } });
  }

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
    policies = new PolicyService(h.prisma as never);
    // The harness stubs the config reads with null; the recurring sale reads the tax rate, the deposit defaults and the
    // collect-at-order switch, so both services read the tenant's real rows (the way SystemConfigService does).
    const reader = {
      get: async (key: string) =>
        (await h.prisma.forTenant().systemConfig.findFirst({ where: { key } }))?.value ?? null,
      getAll: async () => ({}),
      set: async () => undefined,
    };
    (h.orders as any).systemConfig = reader;
    (h.orders as any).policies = policies;
    (h.invoicesService as any).systemConfig = reader;
    const moduleRef = await Test.createTestingModule({
      providers: [
        RecurringInvoicesService,
        { provide: PrismaService, useValue: h.prisma },
        { provide: TenantContextService, useValue: h.tenantCtx },
        { provide: InvoicesService, useValue: h.invoicesService },
        // PR 3 injects the order engine; a provider the master service never asks for is harmless
        { provide: OrdersService, useValue: h.orders },
        { provide: FeatureConfigService, useValue: h.orders.featureConfig },
        { provide: NotificationsService, useValue: { sendToUser: jest.fn().mockResolvedValue(1) } },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(true) } },
        {
          provide: SellingRestrictionsService,
          useValue: {
            assertLinesSellable: jest.fn().mockResolvedValue(undefined),
            // the unattended run asks the non-throwing check before it claims the cycle
            checkLinesSellable: jest.fn().mockResolvedValue({ outcome: "ALLOW", reasons: [] }),
          },
        },
      ],
    }).compile();
    recurring = moduleRef.get(RecurringInvoicesService);
  }, 120_000);

  afterAll(async () => {
    for (const tenantId of createdTenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await cleanupTenant(tenantId).catch((e: unknown) =>
        console.warn(
          `recurring-sale db spec cleanup (${tenantId}): ${e instanceof Error ? e.message : e}`,
        ),
      );
    }
    await h?.prisma.$disconnect();
  }, 120_000);

  /** The switch on: the stored row the run reads (W-2553) and the fake the other readers ask. */
  async function switchOn(tenantId: string) {
    h.switchOn.add(tenantId);
    await h.prisma.tenantFeatureConfig.create({
      data: { tenantId, featureKey: INVOICE_EDIT_MOVES_STOCK_KEY, mode: "on", reason: "DB spec" },
    });
  }

  /** A test tenant with one customer, four products and a staff user. Nothing is a live client's. */
  async function seed(o: SeedOpts = {}) {
    const { prisma } = h;
    tenantSeq += 1;
    const slug = assertTestTenant(`qa-if1sr3-${RUN}-${tenantSeq}`, "recurring-sale.db.spec.ts");
    const tenantId = (await prisma.tenant.create({ data: { slug, name: `if1sr3 ${slug}` } })).id;
    createdTenantIds.push(tenantId);
    if (o.on !== false) await switchOn(tenantId);
    const mkUser = async (tag: string, role: string) =>
      (
        await prisma.user.create({
          data: {
            email: `${tag}-${slug}@example.invalid`,
            username: `${tag}-${slug}`,
            role: role as never,
            tenantId,
          },
        })
      ).id;
    const buyerId = await mkUser("c", "CUSTOMER");
    const staffId = await mkUser("s", "OPERATOR");
    const customer = await prisma.customer.create({
      data: {
        userId: buyerId,
        businessName: "Acme Retail",
        contactName: "Tester",
        tenantId,
        email: o.email === null ? null : (o.email ?? `acme-${slug}@example.invalid`),
        ...(o.deposit != null ? { defaultDepositPercent: o.deposit.toFixed(2) } : {}),
        ...(o.exempt ? { isTaxExempt: true } : {}),
        ...(o.creditLimit != null ? { creditLimit: o.creditLimit.toFixed(2) } : {}),
      },
    });
    const stock = o.stock ?? 100;
    const mkProduct = (key: ProductKey, data: Record<string, unknown>) =>
      prisma.product.create({
        data: { name: `Acme ${key} ${slug}`, currentStock: stock, tenantId, ...data } as never,
      });
    const products = {
      P12: await mkProduct("P12", { unit: "case", pricePerUnit: 40, unitsPerBox: 12 }),
      P1: await mkProduct("P1", { unit: "ea", pricePerUnit: 5 }),
      PB: await mkProduct("PB", { unit: "ea", pricePerUnit: 4 }),
      PD: await mkProduct("PD", { unit: "lb", pricePerUnit: 3.5 }),
    };
    const cfg = (key: string, value: string) =>
      prisma.systemConfig.create({ data: { tenantId, key, value } });
    if (o.taxPct) await cfg("settings.taxRate", o.taxPct);
    if (o.collectAtOrder) await cfg("invoice.depositCollectAtOrder", "true");
    if (o.defaultTerms) await cfg("invoice.defaultTerms", o.defaultTerms);
    if (o.creditLimit != null) {
      // W-1963: the gate is the policy credit.limitMode = block (the old SystemConfig switch is retired).
      await prisma.policyValue.create({
        data: {
          tenantId,
          key: "credit.limitMode",
          scopeType: "TENANT",
          value: "block",
          reason: "recurring-sale.db.spec",
        },
      });
      policies.invalidate(tenantId);
    }
    if (o.tenantNotes)
      await prisma.tenantConfig.create({ data: { tenantId, invoiceNotes: o.tenantNotes } });
    const staff = {
      sub: staffId,
      username: "staff",
      role: "OPERATOR",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    } as JwtPayload;
    const inTenant = <T>(fn: () => Promise<T>) => h.tenantCtx.run(tenantId, fn);

    async function template(t: TemplateOpts) {
      return prisma.recurringInvoice.create({
        data: {
          customerId: customer.id,
          frequency: "MONTHLY",
          dayOfMonth: 1,
          nextRunAt: FIRST_DUE,
          autoSend: t.autoSend ?? true,
          notes: t.notes ?? null,
          terms: t.terms ?? null,
          discount: (t.discount ?? 0).toFixed(2),
          shippingFee: (t.shippingFee ?? 0).toFixed(2),
          tenantId,
          items: {
            create: t.lines.map((l) => ({
              description: l.p ? products[l.p].name : (l.desc ?? "Custom charge"),
              productId: l.p ? products[l.p].id : null,
              qty: l.qty,
              unitPrice: l.price,
              taxRate: l.tax ?? o.taxFraction ?? 0,
              ...(l.discount != null ? { discount: l.discount } : {}),
              tenantId,
            })),
          },
        },
      });
    }
    /** One cron-style (unattended) run of the template; a throw is returned, never swallowed. */
    async function run(riId: string) {
      const ri = await prisma.recurringInvoice.findUnique({
        where: { id: riId },
        include: { items: true, customer: true },
      });
      try {
        await inTenant(() => (recurring as any).generateInvoiceFromTemplate(ri));
        return { error: null as unknown };
      } catch (error) {
        return { error };
      }
    }
    return {
      tenantId,
      customerId: customer.id,
      staff,
      products,
      inTenant,
      template,
      run,
      tpl: (id: string) => prisma.recurringInvoice.findUniqueOrThrow({ where: { id } }),
      orders: () => prisma.order.findMany({ where: { tenantId }, orderBy: { createdAt: "asc" } }),
      invoices: () =>
        prisma.invoice.findMany({ where: { tenantId }, orderBy: { createdAt: "asc" } }),
      lines: (invoiceId: string) =>
        prisma.invoiceItem.findMany({
          where: { invoiceId },
          orderBy: [{ position: "asc" }, { description: "asc" }],
        }),
      moves: () =>
        prisma.stockMovement.findMany({ where: { tenantId }, orderBy: { createdAt: "asc" } }),
      emailLogs: (invoiceId: string) =>
        prisma.auditLog.count({
          where: { tenantId, action: AUDIT_ACTIONS.INVOICE_EMAILED, entityId: invoiceId },
        }),
      onHand: async (key: ProductKey) =>
        Number(
          (await prisma.product.findUniqueOrThrow({ where: { id: products[key].id } }))
            .currentStock,
        ),
    };
  }
  type Seeded = Awaited<ReturnType<typeof seed>>;

  /** The figures a customer reads on an invoice, for the parity matrix. */
  async function figures(t: Seeded, invoiceId: string) {
    const inv = await h.prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
    return {
      total: Number(inv.total),
      subtotal: Number(inv.subtotal),
      taxAmount: Number(inv.taxAmount),
      discount: Number(inv.discount),
      shippingFee: Number(inv.shippingFee),
      terms: inv.terms,
      paymentTermsLabel: inv.paymentTermsLabel,
      dueDate: inv.dueDate?.toISOString() ?? null,
      issueDay: inv.issueDate.toISOString().slice(0, 10),
      lines: (await t.lines(invoiceId)).map((l) => ({
        description: l.description,
        qty: Number(l.qty),
        unitPrice: Number(l.unitPrice),
        subtotal: Number(l.subtotal),
      })),
    };
  }

  const invoicesMessaging = () => (h.invoicesService as any).messaging.notifyEvent as jest.Mock;
  const emailTransport = () => (h.invoicesService as any).emailService.sendInvoice as jest.Mock;
  const sentNotices = () =>
    invoicesMessaging().mock.calls.filter((c: any[]) => c[0] === NotificationEvent.INVOICE_SENT);

  const TWO_LINES: LineDef[] = [
    { p: "P1", qty: 3, price: 5 },
    { p: "PB", qty: 2, price: 4 },
  ];

  // ───────────────────────────── T3: the parity matrix (guard on master) ─────────────────────────────

  const ROWS: Array<{
    name: string;
    seed?: SeedOpts;
    tpl: Omit<TemplateOpts, "autoSend">;
    cutover?: Date | null;
  }> = [
    {
      name: "a boxed line at the live pack (2.5 of a 12-pack)",
      tpl: { lines: [{ p: "P12", qty: 2.5, price: 40 }] },
    },
    { name: "a piece line", tpl: { lines: [{ p: "P1", qty: 3, price: 5 }] } },
    { name: "a decimal quantity", tpl: { lines: [{ p: "PD", qty: 2.5, price: 3.5 }] } },
    {
      name: "an unlisted line beside a product line",
      tpl: {
        lines: [
          { p: "P1", qty: 1, price: 5 },
          { p: null, desc: "Delivery charge", qty: 1, price: 15 },
        ],
      },
    },
    {
      name: "mixed lines at an agreed price below the list price",
      seed: { taxPct: "8", taxFraction: 0.08 },
      tpl: {
        lines: [
          { p: "P12", qty: 1, price: 38 },
          { p: "P1", qty: 4, price: 4.25 },
          { p: null, desc: "Setup", qty: 2, price: 7.5 },
        ],
      },
    },
    {
      name: "a header discount, legacy discount mode",
      seed: { taxPct: "8", taxFraction: 0.08 },
      tpl: { lines: TWO_LINES, discount: 3 },
      cutover: null,
    },
    {
      name: "a header discount, pre-tax discount mode",
      seed: { taxPct: "8", taxFraction: 0.08 },
      tpl: { lines: TWO_LINES, discount: 3 },
      cutover: CUTOVER,
    },
    { name: "a shipping fee", tpl: { lines: TWO_LINES, shippingFee: 7.5 } },
    {
      name: "a tax-exempt customer",
      seed: { exempt: true, taxPct: "8", taxFraction: 0 },
      tpl: { lines: TWO_LINES },
    },
    { name: "a taxed tenant", seed: { taxPct: "8", taxFraction: 0.08 }, tpl: { lines: TWO_LINES } },
    { name: "a zero-rate tenant", tpl: { lines: TWO_LINES, terms: "Net 30" } },
    {
      name: "a tenant with default terms Net 30 still gets today's (null) terms on a recurring sale",
      seed: { defaultTerms: "Net 30" },
      tpl: { lines: TWO_LINES },
    },
  ];

  describe("T3 parity matrix: the sale-path invoice equals today's path to the cent", () => {
    for (const row of ROWS) {
      it(`T3 ${row.name}`, async () => {
        const t = await seed({ ...row.seed, on: false });
        const today = await t.template({ ...row.tpl, autoSend: true });
        const sale = await t.template({ ...row.tpl, autoSend: true });
        const at = row.cutover === undefined ? null : row.cutover;
        // today's path: the switch is off for this tenant
        await underCutover(at, () => t.run(today.id));
        await switchOn(t.tenantId); // the same template, run as the build runs a switched-on tenant
        await underCutover(at, () => t.run(sale.id));
        const invoices = await t.invoices();
        expect(invoices).toHaveLength(2);
        const [a, b] = await Promise.all(invoices.map((i) => figures(t, i.id)));
        expect(a.total).toBeGreaterThan(0); // a fixture that bills nothing proves nothing
        // the second invoice really came from the sale path (a silent fallback would compare today's path with itself)
        expect([invoices[0].orderId, invoices[1].orderId !== null]).toEqual([null, true]);
        expect(b).toEqual(a);
      }, 120_000);
    }
  });

  // ───────────────────────────── T4: notes ─────────────────────────────

  it("T4 the template's notes reach the invoice; no notes and no business default store none", async () => {
    const t = await seed({ tenantNotes: "Business default notes" });
    const withNotes = await t.template({ lines: TWO_LINES, notes: "Thank you from Acme" });
    await t.run(withNotes.id);
    const [inv] = await t.invoices();
    expect(inv.orderId).not.toBeNull(); // the sale path ran
    // naive: the business default, or "Order #N"
    expect(inv.notes).toBe("Thank you from Acme");

    const bare = await seed();
    const noNotes = await bare.template({ lines: TWO_LINES, notes: null });
    await bare.run(noNotes.id);
    const [plain] = await bare.invoices();
    expect(plain.orderId).not.toBeNull();
    expect(plain.notes).toBeNull(); // naive: "Order #<n>"
  }, 120_000);

  // ───────────────────────────── T5, T6, T17: templates that stay on today's path ─────────────────────────────

  it("T5 a customer with a default deposit of 25 stays on today's path (guard on master)", async () => {
    const t = await seed({ deposit: 25, collectAtOrder: true });
    const ri = await t.template({ lines: TWO_LINES });
    await t.run(ri.id);
    const [inv] = await t.invoices();
    expect(inv.orderId).toBeNull(); // naive: an order, depositPercent 25
    expect(inv.depositPercent).toBeNull(); // naive: 25
    expect(await t.orders()).toHaveLength(0);
    expect(await t.moves()).toHaveLength(0);
    // W-1821: under deposit-collect-at-order the invoice is never SENT without the email that says so
    expect(await t.emailLogs(inv.id)).toBe(inv.status === "SENT" ? 1 : 0);
    const shape = await t.inTenant(() => recurring.findOneWithShape(ri.id));
    expect((shape as any).saleShape).toMatchObject({ takesStock: false, reasonCode: "DEPOSIT" });
  }, 120_000);

  it("T6 1.3 of a 12-pack stays on today's path: no stock row, reason PARTIAL_BOX", async () => {
    const t = await seed();
    const ri = await t.template({ lines: [{ p: "P12", qty: 1.3, price: 40 }] });
    const shape = await t.inTenant(() => recurring.findOneWithShape(ri.id));
    expect((shape as any).saleShape).toMatchObject({
      takesStock: false,
      reasonCode: "PARTIAL_BOX",
    });
    await t.run(ri.id);
    const [inv] = await t.invoices();
    expect(inv.orderId).toBeNull();
    expect(await t.moves()).toHaveLength(0); // naive: a stock row read as boxes (or a 400)
    expect(await t.onHand("P12")).toBe(100);
  }, 120_000);

  // ───────────────────────────── rule 2c on every line ─────────────────────────────

  for (const [code, custom] of [
    ["OWN_TAX_RATE", { p: null, desc: "Delivery charge", qty: 1, price: 15, tax: 0 }],
    ["LINE_DISCOUNT", { p: null, desc: "Setup", qty: 1, price: 15, discount: 2 }],
  ] as const) {
    it(`rule 2c: a custom line that breaks it (${code}) refuses and runs today's path`, async () => {
      const t = await seed({ taxPct: "8", taxFraction: 0.08 });
      const ri = await t.template({ lines: [{ p: "P1", qty: 3, price: 5 }, custom] });
      const shape = await t.inTenant(() => recurring.findOneWithShape(ri.id));
      expect((shape as any).saleShape).toEqual({ takesStock: false, reasonCode: code, line: 2 });
      expect((await t.run(ri.id)).error).toBeNull();
      const [inv] = await t.invoices();
      expect(inv.orderId).toBeNull();
      expect(await t.orders()).toHaveLength(0);
      expect(await t.moves()).toHaveLength(0);
    }, 120_000);
  }

  it("T17 auto-send off stays on today's path: no order, reason AUTO_SEND_OFF (guard on master)", async () => {
    const t = await seed();
    const ri = await t.template({ lines: TWO_LINES, autoSend: false });
    await t.run(ri.id);
    const [inv] = await t.invoices();
    expect(inv.orderId).toBeNull(); // naive: a DRAFT order and a DRAFT invoice
    expect(inv.status).toBe("DRAFT");
    expect(await t.orders()).toHaveLength(0);
    const shape = await t.inTenant(() => recurring.findOneWithShape(ri.id));
    expect((shape as any).saleShape).toMatchObject({
      takesStock: false,
      reasonCode: "AUTO_SEND_OFF",
    });
  }, 120_000);

  // ───────────────────────────── T7, T8: the claim-token key ─────────────────────────────

  it("T7 a next run set back to a used date bills a new sale after a void", async () => {
    const t = await seed();
    const ri = await t.template({ lines: TWO_LINES });
    await t.run(ri.id);
    const first = await t.tpl(ri.id);
    const [inv1] = await t.invoices();
    expect(inv1.orderId).not.toBeNull();
    // the first sale is voided; staff set the next run back to the date the first claim already used
    await h.prisma.invoice.update({
      where: { id: inv1.id },
      data: { status: "VOID", voidedAt: new Date() },
    });
    await h.prisma.order.update({ where: { id: inv1.orderId! }, data: { status: "CANCELLED" } });
    await h.prisma.recurringInvoice.update({
      where: { id: ri.id },
      data: { nextRunAt: FIRST_DUE },
    });
    await t.run(ri.id);
    const second = await t.tpl(ri.id);
    // naive (a key on nextRunAt): 1 invoice, FAILED with the replay conflict, nextRunAt unchanged after two runs
    expect(await t.invoices()).toHaveLength(2);
    expect(second.lastRunStatus).toBe("SUCCESS");
    expect(second.lastError).toBeNull();
    expect(second.nextRunAt.getTime()).toBeGreaterThan(Date.now());
    const keys = (await t.orders()).map((o) => o.idempotencyKey);
    expect(keys).toEqual([
      `recurring:${ri.id}:${first.lastRunAt!.getTime()}`,
      `recurring:${ri.id}:${second.lastRunAt!.getTime()}`,
    ]);
    expect(new Set(keys).size).toBe(2);
  }, 120_000);

  it("T8 a next run set back to a used date bills a new sale when the old one is live", async () => {
    const t = await seed();
    const ri = await t.template({ lines: TWO_LINES });
    await t.run(ri.id);
    await h.prisma.recurringInvoice.update({
      where: { id: ri.id },
      data: { nextRunAt: FIRST_DUE },
    });
    await t.run(ri.id);
    const invoices = await t.invoices();
    // naive: 1 invoice and a second email-log row for the old invoice id
    expect(invoices).toHaveLength(2);
    expect(await Promise.all(invoices.map((i) => t.emailLogs(i.id)))).toEqual([1, 1]);
    expect(await t.orders()).toHaveLength(2);
  }, 120_000);

  // ───────────────────────────── T9, G3, T10, T11: failure semantics ─────────────────────────────

  it("T9 an invoice-step failure after the order is saved spends the cycle", async () => {
    const t = await seed();
    const ri = await t.template({ lines: TWO_LINES });
    const spy = jest
      .spyOn(h.invoicesService, "createInvoiceFromOrder")
      .mockRejectedValueOnce(new Error("invoice step failed"));
    try {
      await t.run(ri.id);
    } finally {
      spy.mockRestore();
    }
    const after = await t.tpl(ri.id);
    // naive: the cycle is given back (nextRunAt restored), a second order the next night
    expect(after.nextRunAt.getTime()).toBeGreaterThan(FIRST_DUE.getTime());
    expect(await t.orders()).toHaveLength(1);
    expect(after.lastRunStatus).toBe("FAILED");
    expect(after.lastError).toBe("RECURRING_SALE_DRAFT_KEPT");
  }, 120_000);

  it("G3 a failure before any order gives the cycle back (REG-B106; guard on master)", async () => {
    const t = await seed();
    const ri = await t.template({ lines: TWO_LINES });
    // whichever path runs fails before it writes anything: today's create, or the sale's draft
    const spies = [
      jest.spyOn(h.invoicesService, "create").mockRejectedValue(new Error("before any order")),
      jest.spyOn(h.orders, "createSale").mockRejectedValue(new Error("before any order")),
    ];
    let outcome: { error: unknown };
    try {
      outcome = await t.run(ri.id);
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
    expect(outcome.error).toBeTruthy();
    const after = await t.tpl(ri.id);
    expect(after.nextRunAt.getTime()).toBe(FIRST_DUE.getTime()); // given back
    expect(after.lastRunStatus).toBe("FAILED");
    expect(await t.orders()).toHaveLength(0);
    expect(await t.invoices()).toHaveLength(0);
  }, 120_000);

  it("T10 an over-limit customer: the draft is kept and the run says so", async () => {
    const t = await seed({ creditLimit: 1 });
    const ri = await t.template({ lines: TWO_LINES });
    await t.run(ri.id);
    const after = await t.tpl(ri.id);
    // naive: the raw 409 text in lastError and the cycle given back
    expect(after.lastRunStatus).toBe("FAILED");
    expect(after.lastError).toBe("RECURRING_SALE_CREDIT");
    expect(after.lastError).not.toMatch(/credit limit|409|conflict/i);
    expect(after.nextRunAt.getTime()).toBeGreaterThan(FIRST_DUE.getTime()); // the cycle is spent
    expect(await t.moves()).toHaveLength(0);
    const [order] = await t.orders();
    expect(order.status).toBe("DRAFT");
    const [inv] = await t.invoices();
    expect(inv.status).toBe("DRAFT");
    expect(inv.orderId).toBe(order.id);
    expect(inv.recurringInvoiceId).toBe(ri.id);
    // the next cycle mints its own sale
    await h.prisma.recurringInvoice.update({
      where: { id: ri.id },
      data: { nextRunAt: FIRST_DUE },
    });
    await t.run(ri.id);
    const orders = await t.orders();
    expect(orders).toHaveLength(2);
    expect(new Set(orders.map((o) => o.idempotencyKey)).size).toBe(2);
  }, 120_000);

  it("T11 a restriction added between the pre-check and the promote is recorded as RECURRING_SALE_RESTRICTED", async () => {
    const t = await seed();
    const ri = await t.template({ lines: TWO_LINES });
    const spy = jest.spyOn(h.orders, "changeStatus").mockRejectedValueOnce(
      new ConflictException({
        code: "RESTRICTION_WARNING",
        message: "A line is restricted for this customer",
      }),
    );
    let calls: any[][] = [];
    try {
      await t.run(ri.id);
      calls = spy.mock.calls as any[][];
    } finally {
      spy.mockRestore();
    }
    const after = await t.tpl(ri.id);
    expect(calls).toHaveLength(1); // the promote was attempted once
    expect(after.lastRunStatus).toBe("FAILED");
    expect(after.lastError).toBe("RECURRING_SALE_RESTRICTED");
    expect(after.lastError).not.toContain("RESTRICTION_WARNING"); // naive: the raw code text
    // the principal never carries an acknowledgement
    expect(calls[0][1]).not.toHaveProperty("restrictionOverrides");
    expect(calls[0][1]).not.toHaveProperty("warningHash");
  }, 120_000);

  // ───────────────────────────── W-2594: Run now twice ─────────────────────────────

  it.each([
    { name: "a plain template", on: false, sales: 0 },
    { name: "an invoice-led template", on: true, sales: 1 },
  ])(
    "W-2594 $name pressed twice with the same date bills once, the second press is a 409",
    async ({ on, sales }) => {
      const t = await seed({ on });
      const ri = await t.template({ lines: TWO_LINES });
      const press = (at: Date) =>
        t.inTenant(() => recurring.runNow(ri.id, t.staff, { nextRunAt: at.toISOString() }));

      const first: any = await press(FIRST_DUE);
      const billed = await t.tpl(ri.id);
      const moves = (await t.moves()).length;
      const second: any = await press(FIRST_DUE).then(
        () => null,
        (e) => e,
      );

      // the answer is the invoice itself, on the sale path too (not the email send's receipt)
      expect(first.id).toBe((await t.invoices())[0].id);
      expect(second?.getStatus()).toBe(409);
      expect(second.getResponse()).toMatchObject({
        code: "RECURRING_PERIOD_CHANGED",
        nextRunAt: billed.nextRunAt.toISOString(),
      });
      expect(billed.nextRunAt.getTime()).toBeGreaterThan(FIRST_DUE.getTime());
      expect((await t.tpl(ri.id)).nextRunAt).toEqual(billed.nextRunAt); // moved once
      expect(await t.invoices()).toHaveLength(1);
      expect(await t.orders()).toHaveLength(sales);
      expect(await t.moves()).toHaveLength(moves);
    },
    120_000,
  );

  // ───────────────────────────── T12, T18: who the run names ─────────────────────────────

  it("T12 an unattended run names no user and breaks no key", async () => {
    const t = await seed();
    const ri = await t.template({ lines: TWO_LINES });
    const out = await t.run(ri.id);
    expect(out.error).toBeNull(); // master and a sentinel `sub`: the User foreign key fails at the promote
    const [order] = await t.orders();
    const [inv] = await t.invoices();
    expect(inv.orderId).toBe(order.id); // master: null
    const sales = (await t.moves()).filter((m) => m.type === "SALE");
    expect(sales).toHaveLength(2); // master: 0 stock rows
    expect(sales.map((m) => m.reference)).toEqual([`ORDER:${order.id}`, `ORDER:${order.id}`]);
    expect(sales.map((m) => m.performedById)).toEqual([null, null]);
    const resolved = await h.prisma.orderReviewFlag.findMany({
      where: { tenantId: t.tenantId, resolvedById: { not: null } },
    });
    expect(resolved).toEqual([]);
    const items = await h.prisma.orderItem.findMany({ where: { orderId: order.id } });
    expect(items).toHaveLength(2);
    expect(items.map((i) => i.overriddenBy)).toEqual([null, null]);
  }, 120_000);

  it("T18 Run now names the clicker", async () => {
    const t = await seed();
    const ri = await t.template({ lines: TWO_LINES });
    await t.inTenant(() => recurring.runNow(ri.id, t.staff));
    const [order] = await t.orders();
    expect(order).toBeDefined(); // master: no order
    const sales = (await t.moves()).filter((m) => m.type === "SALE");
    expect(sales).toHaveLength(2);
    expect(sales.map((m) => m.performedById)).toEqual([t.staff.sub, t.staff.sub]);
  }, 120_000);

  // ───────────────────────────── T14, T15, T16: send and stock ─────────────────────────────

  it("T14 an auto-send run emails exactly once", async () => {
    const t = await seed();
    const ri = await t.template({ lines: TWO_LINES });
    emailTransport().mockClear();
    invoicesMessaging().mockClear();
    await t.run(ri.id);
    const [inv] = await t.invoices();
    expect(inv.orderId).not.toBeNull();
    expect(inv.status).toBe("SENT");
    expect(await t.emailLogs(inv.id)).toBe(1); // naive (sendSale): SENT with 0 email-log rows
    expect(emailTransport()).toHaveBeenCalledTimes(1);
    expect(sentNotices()).toHaveLength(1);
  }, 120_000);

  it("T15 no email on file after the promote: delivered, stock taken, invoice DRAFT, FAILED not-emailed", async () => {
    const t = await seed({ email: null });
    const ri = await t.template({ lines: TWO_LINES });
    await t.run(ri.id);
    const [order] = await t.orders();
    const [inv] = await t.invoices();
    expect(order.status).toBe("DELIVERED"); // master: no order
    expect((await t.moves()).filter((m) => m.type === "SALE")).toHaveLength(2);
    expect(inv.status).toBe("DRAFT");
    const after = await t.tpl(ri.id);
    expect(after.lastRunStatus).toBe("FAILED");
    expect(after.lastError).toContain(RUN_SEND_FAILED_ERROR); // the B1251 text
    expect(after.lastError).toContain(inv.id);
  }, 120_000);

  it("T16 an unattended run past stock on hand is allowed and leaves stock below zero", async () => {
    const t = await seed({ stock: 2 });
    const ri = await t.template({ lines: [{ p: "P1", qty: 5, price: 5 }] });
    await t.run(ri.id);
    const after = await t.tpl(ri.id);
    // naive resolves source "promotion": the run is refused for stock
    expect(after.lastRunStatus).toBe("SUCCESS");
    expect((await t.moves()).filter((m) => m.type === "SALE")).toHaveLength(1);
    expect(await t.onHand("P1")).toBe(-3); // master: 2 (nothing taken)
  }, 120_000);

  // ───────────────────────────── G4: the switch off is byte-identical to master ─────────────────────────────

  it("G4 a tenant with the switch off is byte-identical to master (guard)", async () => {
    const t = await seed({ on: false });
    const ri = await t.template({ lines: [{ p: "P12", qty: 2.5, price: 40 }] });
    const out = await t.run(ri.id);
    expect(out.error).toBeNull();
    const after = await t.tpl(ri.id);
    expect(after.lastRunStatus).toBe("SUCCESS");
    expect(after.lastError).toBeNull();
    expect(after.lastRunAt).not.toBeNull();
    expect(after.nextRunAt.getTime()).toBeGreaterThan(Date.now());
    const [inv] = await t.invoices();
    expect(inv.orderId).toBeNull();
    expect(inv.recurringInvoiceId).toBe(ri.id);
    expect(inv.status).toBe("SENT");
    expect(await t.emailLogs(inv.id)).toBe(1);
    expect(await t.orders()).toHaveLength(0);
    expect(await t.moves()).toHaveLength(0);
    const [line] = await t.lines(inv.id);
    expect([
      Number(line.boxes),
      Number(line.pieces),
      Number(line.qty),
      Number(line.unitsPerBox),
      Number(line.subtotal),
    ]).toEqual([2, 6, 30, 12, 100]);
    expect(Number(inv.total)).toBe(100);
  }, 120_000);

  // ───────────────────────────── W-3063: the day the schedule names, both paths ─────────────────────────────

  it.each([
    ["on (a sale)", true],
    ["off (a plain invoice)", false],
  ])(
    "W-3063 the switch %s: New York, due Jan 1: nothing at 00:00 UTC, one invoice of 2027 at 10:00 UTC",
    async (_name, on) => {
      const t = await seed({ on });
      await h.prisma.tenantConfig.create({
        data: { tenantId: t.tenantId, timezone: "America/New_York" },
      });
      const ri = await t.template({ lines: TWO_LINES });
      await h.prisma.recurringInvoice.update({
        where: { id: ri.id },
        data: { nextRunAt: new Date("2027-01-01T00:00:00Z") },
      });
      // the sweep must bill only this spec's tenant, whatever else the database holds
      const tenants = jest
        .spyOn(h.prisma.tenant, "findMany")
        .mockResolvedValue([{ id: t.tenantId }] as never);
      const tick = async (iso: string) => {
        jest.useFakeTimers({
          now: new Date(iso),
          doNotFake: ["setTimeout", "setInterval", "setImmediate", "nextTick", "queueMicrotask"],
        });
        await recurring.generateDueRecurringInvoices();
      };
      try {
        await tick("2027-01-01T00:00:00Z");
        expect(await t.invoices()).toHaveLength(0); // master: one, dated 2026-12-31
        await tick("2027-01-01T10:00:00Z");
        await tick("2027-01-02T00:00:00Z");
      } finally {
        jest.useRealTimers();
        tenants.mockRestore();
      }
      const invoices = await t.invoices();
      expect(invoices.map((i) => i.issueDate.toISOString().slice(0, 10))).toEqual(["2027-01-01"]);
      expect(invoices[0].invoiceNumber).toContain("2027");
      expect(await t.orders()).toHaveLength(on ? 1 : 0);
      expect((await t.tpl(ri.id)).lastRunStatus).toBe("SUCCESS");
    },
    120_000,
  );
});
