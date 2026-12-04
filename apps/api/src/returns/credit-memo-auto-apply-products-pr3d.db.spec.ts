/**
 * B1660 PR-3d T12-T15 (R-1652), REAL Postgres: the save-time "Automatically apply credits" pass after a PRODUCTS memo.
 *
 * The memo door's capture settles the note on its carrying order first (unchanged, whatever the setting says); then the
 * pass takes what is LEFT of the note, oldest invoice first, only if the one predicate (`sweepableCredits`) returns it:
 * a note whose carrying order is not met is reserved and stays held. T12 ON with a remainder, T13 held (no invoice on the
 * carrying order yet), T14 OFF (today's behaviour: no pass), T15 from a PAID invoice (order met, nothing settled).
 *
 * Test tenants `qa-1660d-p-<run>-<n>` only. Run with `npm run local:test:db`.
 */
import { randomUUID } from "crypto";
import { Test } from "@nestjs/testing";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { ReturnsService } from "./returns.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { AuditService } from "../audit/audit.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { NumberingService } from "../import/numbering.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { IdempotencyService } from "../common/idempotency.service";
import { EncryptionService } from "../common/encryption.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { InlineReturnsQuoteService } from "./inline-returns-quote.service";
import { InlineReturnsService } from "./inline-returns.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const PRICE = 10;

describeDb("B1660 PR-3d: the save-time pass after a products memo (R-1652), real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let creditNotes: CreditNotesService;
  let inline: any;
  const tenantIds: string[] = [];
  let seq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const anyMethod = new Proxy(
      {},
      { get: (_t, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : jest.fn()) },
    );
    const numbering = {
      reserveNext: jest.fn().mockImplementation(async () => `N-1660DP-${RUN}-${++seq}`),
    };
    const mod = await Test.createTestingModule({
      providers: [
        CreditNotesService,
        ReturnsService,
        RegulatedLedgerService,
        CommissionEngineService,
        AuditService,
        { provide: PrismaService, useValue: prisma },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
        { provide: RouteFlowGateway, useValue: anyMethod },
        { provide: NumberingService, useValue: numbering },
      ],
    }).compile();
    creditNotes = mod.get(CreditNotesService);
    const systemConfig = new SystemConfigService(
      prisma,
      new EncryptionService({ get: () => undefined } as any),
    );
    const quoteService = new InlineReturnsQuoteService(prisma, systemConfig);
    inline = Object.assign(Object.create(InlineReturnsService.prototype), {
      prisma,
      gateway: anyMethod,
      ledger: mod.get(RegulatedLedgerService),
      creditNotes,
      numbering,
      addonService: { hasAddon: async () => true },
      quoteService,
      idempotency: new IdempotencyService(),
    });
  }, 120_000);

  afterAll(async () => {
    const swallow = () => undefined; // a failed cleanup must never mask a test's result
    for (const tenantId of tenantIds) {
      const where = { where: { tenantId } };
      await prisma.orderCreditNote.deleteMany(where).catch(swallow);
      await prisma.returnItem.deleteMany(where).catch(swallow);
      await prisma.return.deleteMany(where).catch(swallow);
      await prisma.creditNoteItem.deleteMany(where).catch(swallow);
      await prisma.creditNote.deleteMany(where).catch(swallow);
      await prisma.invoicePayment.deleteMany(where).catch(swallow);
      await prisma.invoiceItem.deleteMany(where).catch(swallow);
      await prisma.invoice.deleteMany(where).catch(swallow);
      await prisma.orderItem.deleteMany(where).catch(swallow);
      await prisma.order.deleteMany(where).catch(swallow);
      await prisma.stockMovement.deleteMany({ where: { product: { tenantId } } }).catch(swallow);
      await prisma.product.deleteMany(where).catch(swallow);
      await prisma.customer.deleteMany(where).catch(swallow);
      await prisma.tenantConfig.deleteMany(where).catch(swallow);
      await prisma.user.deleteMany(where).catch(swallow);
      await prisma.auditLog.deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma?.$disconnect();
  });

  type World = { tenantId: string; userId: string; customerId: string; productId: string };

  async function seedWorld(label: string, autoApply: boolean): Promise<World> {
    seq += 1;
    const slug = assertTestTenant(
      `qa-1660d-p-${RUN}-${seq}-${label}`,
      "credit-memo-auto-apply-products-pr3d.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: `b1660dp ${slug}` } });
    const tenantId = tenant.id;
    tenantIds.push(tenantId);
    await prisma.tenantConfig.create({ data: { tenantId, creditAutoApplyOnSend: autoApply } });
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const customer = await prisma.customer.create({
      data: {
        userId: user.id,
        businessName: "b1660dp co",
        contactName: "b1660dp",
        tenantId,
      } as any,
    });
    const product = await prisma.product.create({
      data: {
        tenantId,
        name: `Widget ${slug}`,
        unit: "each",
        pricePerUnit: PRICE,
        currentStock: 0,
      } as any,
    });
    return { tenantId, userId: user.id, customerId: customer.id, productId: product.id };
  }

  /** A delivered sale of `pieces` Widgets: the order, and (unless `invoiced` is false) its invoice, paid `paid` already. */
  async function seedSale(
    w: World,
    tag: string,
    daysAgo: number,
    pieces: number,
    opts: { paid?: number; invoiced?: boolean } = {},
  ) {
    const total = PRICE * pieces;
    const order = await prisma.order.create({
      data: {
        tenantId: w.tenantId,
        customerId: w.customerId,
        orderNumber: `ORD-1660DP-${RUN}-${seq}-${tag}`,
        subtotal: total,
        tax: 0,
        total,
        status: "DELIVERED",
      } as any,
    });
    const orderItem = await prisma.orderItem.create({
      data: {
        tenantId: w.tenantId,
        orderId: order.id,
        productId: w.productId,
        name: "Widget",
        qty: pieces,
        unitPrice: PRICE,
        subtotal: total,
      } as any,
    });
    if (opts.invoiced === false) return { orderId: order.id, invoiceId: null as string | null };
    const paid = opts.paid ?? 0;
    const invoice = await prisma.invoice.create({
      data: {
        tenantId: w.tenantId,
        customerId: w.customerId,
        orderId: order.id,
        invoiceNumber: `INV-1660DP-${RUN}-${seq}-${tag}`,
        status: paid >= total ? "PAID" : paid > 0 ? "PARTIAL" : "SENT",
        issueDate: new Date(Date.now() - daysAgo * 86_400_000),
        subtotal: total,
        discount: 0,
        taxAmount: 0,
        total,
      } as any,
    });
    await prisma.invoiceItem.create({
      data: {
        tenantId: w.tenantId,
        invoiceId: invoice.id,
        orderItemId: orderItem.id,
        productId: w.productId,
        description: "Widget",
        qty: pieces,
        unitPrice: PRICE,
        subtotal: total,
        taxRate: 0,
      } as any,
    });
    if (paid > 0) {
      await prisma.invoicePayment.create({
        data: {
          tenantId: w.tenantId,
          invoiceId: invoice.id,
          amount: paid,
          method: "CASH",
          status: "PAID",
        } as any,
      });
    }
    return { orderId: order.id, invoiceId: invoice.id };
  }

  /** The memo exactly as POST /credit-memos saves it: the Credit memo door, STORE_CREDIT, from the given sale. */
  function giveProductsMemo(w: World, orderId: string, pieces: number) {
    return tenantCtx.run(w.tenantId, () =>
      inline.capture(
        {
          customerId: w.customerId,
          orderId,
          sourceOrderId: orderId,
          items: [{ productId: w.productId, qty: pieces, boxes: 0, pieces }],
          returnKey: `b1660dp-${RUN}-${++seq}`,
          resolution: "STORE_CREDIT",
        },
        {
          sub: w.userId,
          username: "operator",
          role: "OPERATOR" as any,
          status: "ACTIVE" as any,
          forcePasswordChange: false,
          tenantId: w.tenantId,
          tenantSlug: "x",
        } as any,
        "credit-memo",
      ),
    ) as Promise<any>;
  }

  const balanceOf = async (invoiceId: string) => {
    const inv = await prisma.invoice.findUnique({
      where: { id: invoiceId },
      include: { payments: true },
    });
    const paid = inv!.payments
      .filter((p: any) => p.status !== "VOID")
      .reduce((s: number, p: any) => s + Number(p.amount), 0);
    return { status: inv!.status as string, balance: Number(inv!.total) - paid };
  };
  const used = async (creditNoteId: string) =>
    Number((await prisma.creditNote.findUnique({ where: { id: creditNoteId } }))!.amountUsed);

  it("T12: ON, products memo $40 from an open INV-n owing $30, with an older open INV-old: settle pays INV-n, INV-old takes $10, wallet 0", async () => {
    const w = await seedWorld("t12", true);
    const old = await seedSale(w, "old", 10, 3); // $30, open, older
    const invN = await seedSale(w, "n", 1, 4, { paid: 10 }); // $40, $10 paid: owes $30
    const out = await giveProductsMemo(w, invN.orderId, 4);

    const note = await prisma.creditNote.findUnique({ where: { id: out.creditNoteId } });
    expect(Number(note!.amount)).toBe(40); // the memo really is $40 (not a defaulted figure)
    expect(await balanceOf(invN.invoiceId!)).toEqual({ status: "PAID", balance: 0 });
    expect(await balanceOf(old.invoiceId!)).toMatchObject({ balance: 20 }); // $10 of $30: not $40, not left idle
    expect(await used(out.creditNoteId)).toBe(40);
    expect(out.autoApplyResult.applications.map((a: any) => a.applied)).toEqual([10]);
    expect(out.autoApplyResult.remaining).toBe(0);
  }, 60_000);

  it("T13: ON, the carrying order has no invoice yet: the note is held, nothing beyond settle, and the held answer says so", async () => {
    const w = await seedWorld("t13", true);
    const old = await seedSale(w, "old", 10, 3);
    const noInvoice = await seedSale(w, "n", 1, 4, { invoiced: false });
    const out = await giveProductsMemo(w, noInvoice.orderId, 4);

    expect(out.autoApplyResult.held).toBe(true);
    expect(out.autoApplyResult.applications).toEqual([]);
    expect(await balanceOf(old.invoiceId!)).toEqual({ status: "SENT", balance: 30 }); // the old invoice never took it
    expect(await used(out.creditNoteId)).toBe(0);
  }, 60_000);

  it("T12b: ON, settle uses the whole memo on INV-n: nothing is left, so the note is NOT reported as held", async () => {
    const w = await seedWorld("t12b", true);
    await seedSale(w, "old", 10, 3); // an older open invoice that must stay untouched
    const invN = await seedSale(w, "n", 1, 4); // $40 owing
    const out = await giveProductsMemo(w, invN.orderId, 4);

    expect(await balanceOf(invN.invoiceId!)).toEqual({ status: "PAID", balance: 0 });
    expect(await used(out.creditNoteId)).toBe(40);
    expect(out.autoApplyResult.applications).toEqual([]);
    expect(out.autoApplyResult.remaining).toBe(0);
    expect(out.autoApplyResult.held).toBe(false); // spent, not reserved: the form must not say "kept for order"
  }, 60_000);

  it("T13b (guard): ON, the carrying invoice is still open after settle (a price review holds settle): the note stays held, the pass takes nothing", async () => {
    const w = await seedWorld("t13b", true);
    const old = await seedSale(w, "old", 10, 3); // an older open invoice that must stay untouched
    const invN = await seedSale(w, "n", 1, 4); // $40 open, on an order under an open price review
    await prisma.orderReviewFlag.create({
      data: {
        tenantId: w.tenantId,
        orderId: invN.orderId,
        kind: "PRICE_CHANGED_OFFLINE",
        detail: {},
      },
    });
    const out = await giveProductsMemo(w, invN.orderId, 4);

    expect(await balanceOf(invN.invoiceId!)).toEqual({ status: "SENT", balance: 40 }); // settle skipped it
    expect(await balanceOf(old.invoiceId!)).toEqual({ status: "SENT", balance: 30 }); // not taken by the pass
    expect(await used(out.creditNoteId)).toBe(0);
    expect(out.autoApplyResult.held).toBe(true); // credit still open and reserved: the form says "kept for order"
    expect(out.autoApplyResult.applications).toEqual([]);
  }, 60_000);

  it("T14: OFF, the T12 data: settle puts $30 on INV-n, $10 stays on the account, no pass runs", async () => {
    const w = await seedWorld("t14", false);
    const old = await seedSale(w, "old", 10, 3);
    const invN = await seedSale(w, "n", 1, 4, { paid: 10 });
    const out = await giveProductsMemo(w, invN.orderId, 4);

    expect(out.autoApplyResult.enabled).toBe(false);
    expect(await balanceOf(invN.invoiceId!)).toEqual({ status: "PAID", balance: 0 });
    expect(await balanceOf(old.invoiceId!)).toEqual({ status: "SENT", balance: 30 });
    expect(await used(out.creditNoteId)).toBe(30);
  }, 60_000);

  it("T15: ON, from a PAID INV-n with an older open invoice: settle applies 0, the order is met, the pass puts the credit oldest first", async () => {
    const w = await seedWorld("t15", true);
    const old = await seedSale(w, "old", 10, 3); // $30 open
    const invN = await seedSale(w, "n", 1, 4, { paid: 40 }); // PAID
    const out = await giveProductsMemo(w, invN.orderId, 4);

    expect(await balanceOf(old.invoiceId!)).toEqual({ status: "PAID", balance: 0 });
    expect(out.autoApplyResult.applications).toEqual([
      expect.objectContaining({ invoiceId: old.invoiceId, applied: 30 }),
    ]);
    expect(out.autoApplyResult.remaining).toBe(10); // no more unpaid invoices: it stays on the account
    expect(await used(out.creditNoteId)).toBe(30);
  }, 60_000);
});
