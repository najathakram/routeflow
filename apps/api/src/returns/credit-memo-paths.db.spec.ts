/**
 * B1660 PR-3c test 6 (trap 5), BASELINE AT MASTER 3145cc2650 (amendment A2), REAL Postgres.
 *
 * A product-only credit memo (no invoice named) takes the room on the customer's NEWEST sale of the product (INV-A). The
 * memo is then used on an OLDER invoice (INV-B) as a CREDIT_NOTE payment. Master's ruled behaviour (B961 / SA-071c, staff
 * only, with a reason, one audit row per capture) is what this file pins, so a later change to it is a visible diff:
 *   a. the memo takes all pieces of INV-A (ReturnItem.sourceOrderId / sourceInvoiceItemId point at INV-A, not INV-B);
 *   b. the memo is used on INV-B as a CREDIT_NOTE payment, and INV-B is PAID;
 *   c. path (b) on INV-A: the quote gives one unreferenced chunk flagged alreadyReturned; a capture over it with no reason
 *      is 400 INLINE_RETURN_ALREADY_RETURNED_REASON_REQUIRED; with a typed reason it succeeds AND writes the B961 audit row
 *      naming that reason (that row is what makes it not silent);
 *   d. INV-B's quote figures are the same before the memo was made and after it was used there;
 *   e. INV-B was paid with credit: a REFUND capture is 409 REFUND_PAID_WITH_STORE_CREDIT, a STORE_CREDIT capture succeeds.
 * GET /returns/returnable is NOT asserted: it lists products with no live line and is not the source of any of this.
 *
 * Test tenant `qa-b1660c-<run>` only. Run with `npm run local:test:db`.
 */
import { randomUUID } from "crypto";
import { TEST_RECORDER } from "../common/testing/test-recorder";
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
const PIECES = 3;

type Sale = { orderId: string; invoiceId: string; itemId: string; invoiceNumber: string };

describeDb(
  "B1660 PR-3c trap 5: a product-only memo used on another invoice — baseline at master 3145cc2650 (A2), real Postgres",
  () => {
    let prisma: PrismaService;
    let tenantCtx: TenantContextService;
    let creditNotes: CreditNotesService;
    let quoteService: InlineReturnsQuoteService;
    let inline: any;
    let tenantId = "";
    let userId = "";
    let customerId = "";
    let productId = "";
    let saleA: Sale; // the newest sale of the product
    let saleB: Sale; // an older one, the invoice the memo is later used on
    let keySeq = 0;
    let numSeq = 0;
    let memoCreditNoteId = "";
    let bBefore: ReturnType<typeof figures>;

    const staff = () =>
      ({
        sub: userId,
        username: "operator",
        role: "OPERATOR" as any,
        status: "ACTIVE" as any,
        forcePasswordChange: false,
        tenantId,
        tenantSlug: "x",
      }) as any;
    const inTenant = <T>(fn: () => Promise<T>): Promise<T> =>
      tenantCtx.run(tenantId, fn) as Promise<T>;
    const settle = <T>(p: Promise<T>) =>
      p.then(
        (value) => ({ ok: true as const, value }),
        (error) => ({ ok: false as const, error }),
      );
    const errOf = (e: any) => ({
      status: e?.status ?? e?.getStatus?.(),
      body: e?.getResponse?.() ?? { message: String(e?.message ?? e) },
    });
    const items = (extra: Record<string, unknown> = {}) => [
      { productId, qty: PIECES, boxes: 0, pieces: PIECES, ...extra },
    ];
    const quote = (sourceOrderId?: string) =>
      settle(
        inTenant(() =>
          quoteService.quote(
            { customerId, items: items(), ...(sourceOrderId ? { sourceOrderId } : {}) } as any,
            staff(),
          ),
        ),
      );
    /** The quote as the Credit memo door asks for it (memoFields): carries invoiceLines when a source order is named. */
    const memoQuote = (sourceOrderId?: string) =>
      settle(
        inTenant(() =>
          quoteService.quote(
            { customerId, items: items(), ...(sourceOrderId ? { sourceOrderId } : {}) } as any,
            staff(),
            { memoFields: true },
          ),
        ),
      );
    const capture = (
      orderId: string,
      resolution: "STORE_CREDIT" | "REFUND",
      sourceOrderId?: string,
      itemExtra: Record<string, unknown> = {},
    ) =>
      settle(
        inTenant(() =>
          inline.capture(
            {
              customerId,
              orderId,
              items: items(itemExtra),
              returnKey: `b1660c-${RUN}-${++keySeq}`,
              resolution,
              ...(sourceOrderId ? { sourceOrderId } : {}),
            },
            staff(),
          ),
        ),
      );
    /** The figures a quote shows for the returnable goods: total, each chunk, and what the quote says of payment. */
    const figures = (r: any) => {
      expect(r.ok ? "ok" : JSON.stringify(errOf(r.error))).toBe("ok");
      return {
        total: r.value.total,
        chunks: (r.value.chunks ?? []).map((c: any) => ({
          sourceOrderId: c.sourceOrderId,
          pieces: c.pieces,
          unitPrice: c.unitPrice,
          neverSold: c.neverSold ?? false,
          alreadyReturned: c.alreadyReturned ?? false,
        })),
        canRefund: r.value.canRefund,
        paidInFull: r.value.paidInFull,
        paidMethods: r.value.paidMethods,
        paidWithStoreCredit: r.value.paidWithStoreCredit,
      };
    };

    async function seedSale(
      tag: "A" | "B",
      daysAgo: number,
      status: "PAID" | "SENT",
    ): Promise<Sale> {
      const total = PRICE * PIECES;
      const issueDate = new Date(Date.now() - daysAgo * 86_400_000);
      const order = await prisma.order.create({
        data: {
          tenantId,
          customerId,
          orderNumber: `ORD-B1660C-${RUN}-${tag}`,
          subtotal: total,
          tax: 0,
          total,
          status: "DELIVERED",
        } as any,
      });
      const orderItem = await prisma.orderItem.create({
        data: {
          tenantId,
          orderId: order.id,
          productId,
          name: "Widget",
          qty: PIECES,
          unitPrice: PRICE,
          subtotal: total,
        } as any,
      });
      const invoice = await prisma.invoice.create({
        data: {
          tenantId,
          customerId,
          orderId: order.id,
          invoiceNumber: `INV-B1660C-${RUN}-${tag}`,
          status,
          issueDate,
          subtotal: total,
          discount: 0,
          taxAmount: 0,
          total,
        } as any,
      });
      const item = await prisma.invoiceItem.create({
        data: {
          tenantId,
          invoiceId: invoice.id,
          orderItemId: orderItem.id,
          productId,
          description: "Widget",
          qty: PIECES,
          unitPrice: PRICE,
          subtotal: total,
          taxRate: 0,
        } as any,
      });
      if (status === "PAID") {
        await prisma.invoicePayment.create({
          data: {
            tenantId,
            invoiceId: invoice.id,
            amount: total,
            method: "CASH",
            status: "PAID",
          } as any,
        });
      }
      return {
        orderId: order.id,
        invoiceId: invoice.id,
        itemId: item.id,
        invoiceNumber: invoice.invoiceNumber,
      };
    }

    beforeAll(async () => {
      requireLocalDatabaseUrl();
      tenantCtx = new TenantContextService();
      prisma = new PrismaService(tenantCtx);
      await prisma.$connect();
      const anyMethod = new Proxy(
        {},
        {
          get: (_t, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : jest.fn()),
        },
      );
      const numbering = {
        reserveNext: jest.fn().mockImplementation(async () => `N-B1660C-${RUN}-${++numSeq}`),
      };
      const mod = await Test.createTestingModule({
        providers: [
          CreditNotesService,
          ReturnsService,
          RegulatedLedgerService,
          CommissionEngineService,
          AuditService,
          { provide: PrismaService, useValue: prisma },
          {
            provide: EntitlementsService,
            useValue: { hasFlag: jest.fn().mockResolvedValue(false) },
          },
          { provide: RouteFlowGateway, useValue: anyMethod },
          { provide: NumberingService, useValue: numbering },
        ],
      }).compile();
      creditNotes = mod.get(CreditNotesService);
      const systemConfig = new SystemConfigService(
        prisma,
        new EncryptionService({ get: () => undefined } as any),
      );
      quoteService = new InlineReturnsQuoteService(prisma, systemConfig);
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

      const slug = assertTestTenant(`qa-b1660c-${RUN}`, "credit-memo-paths.db.spec.ts");
      const tenant = await prisma.tenant.create({ data: { slug, name: `b1660c ${slug}` } });
      tenantId = tenant.id;
      const user = await prisma.user.create({
        data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
      });
      userId = user.id;
      const customer = await prisma.customer.create({
        data: { userId, businessName: "b1660c co", contactName: "b1660c", tenantId } as any,
      });
      customerId = customer.id;
      const product = await prisma.product.create({
        data: {
          tenantId,
          name: `Widget ${slug}`,
          unit: "each",
          pricePerUnit: PRICE,
          currentStock: 0,
        } as any,
      });
      productId = product.id;
      saleB = await seedSale("B", 10, "SENT"); // older, still open: the memo will pay it
      saleA = await seedSale("A", 1, "PAID"); // the newest sale of the product
    }, 120_000);

    afterAll(async () => {
      const swallow = () => undefined; // a failed cleanup must never mask a test's result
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
      await prisma.user.deleteMany(where).catch(swallow);
      await prisma.auditLog.deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
      await prisma?.$disconnect();
    });

    it("before any memo: INV-A and INV-B each quote one normal chunk of their own sale", async () => {
      bBefore = figures(await quote(saleB.orderId));
      const aBefore = figures(await quote(saleA.orderId));
      expect(bBefore.chunks).toEqual([
        expect.objectContaining({
          sourceOrderId: saleB.orderId,
          pieces: PIECES,
          unitPrice: PRICE,
          alreadyReturned: false,
        }),
      ]);
      expect(aBefore.chunks).toEqual([
        expect.objectContaining({
          sourceOrderId: saleA.orderId,
          pieces: PIECES,
          unitPrice: PRICE,
          alreadyReturned: false,
        }),
      ]);
      expect(bBefore).toMatchObject({ total: 30, paidInFull: false, paidWithStoreCredit: false });
    }, 60_000);

    it("(a) a product-only memo takes all pieces of the newest sale, INV-A, not INV-B", async () => {
      const memo = await capture(saleA.orderId, "STORE_CREDIT");
      expect(memo.ok ? "ok" : JSON.stringify(errOf((memo as any).error))).toBe("ok");
      const rows = await prisma.returnItem.findMany({ where: { tenantId } });
      expect(rows).toHaveLength(1);
      expect(Number(rows[0].qty)).toBe(PIECES);
      expect(rows[0].sourceOrderId).toBe(saleA.orderId);
      expect(rows[0].sourceInvoiceItemId).toBe(saleA.itemId);
      const note = await prisma.creditNote.findFirstOrThrow({ where: { tenantId } });
      memoCreditNoteId = note.id;
      expect(Number(note.amount)).toBe(30);
      expect(note.status).toBe("ISSUED");
    }, 60_000);

    it("(b) the memo is used on INV-B as a CREDIT_NOTE payment and INV-B is PAID", async () => {
      const applied = await settle(
        inTenant(() =>
          creditNotes.applyToInvoice(
            memoCreditNoteId,
            saleB.invoiceId,
            TEST_RECORDER,
            PRICE * PIECES,
          ),
        ),
      );
      expect(applied.ok ? "ok" : JSON.stringify(errOf((applied as any).error))).toBe("ok");
      const payments = await prisma.invoicePayment.findMany({
        where: { invoiceId: saleB.invoiceId },
      });
      expect(payments.map((p: any) => [p.method, Number(p.amount)])).toEqual([["CREDIT_NOTE", 30]]);
      const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: saleB.invoiceId } });
      expect(inv.status).toBe("PAID");
    }, 60_000);

    it("PR-3c A2: with an invoice named, the memo quote lists that order's invoice lines: INV-A's line has nothing left, INV-B's is untouched; none without one", async () => {
      const onA = (await memoQuote(saleA.orderId)) as any;
      expect(onA.ok).toBe(true);
      expect(onA.value.invoiceLines).toEqual([
        {
          invoiceItemId: saleA.itemId,
          invoiceNumber: expect.any(String),
          productId,
          leftToCredit: 0,
        },
      ]);
      const onB = (await memoQuote(saleB.orderId)) as any;
      expect(onB.value.invoiceLines).toEqual([
        {
          invoiceItemId: saleB.itemId,
          invoiceNumber: expect.any(String),
          productId,
          leftToCredit: PIECES,
        },
      ]);
      expect(((await memoQuote()) as any).value.invoiceLines).toBeUndefined();
    }, 60_000);

    it("(c) path (b) on INV-A: one unreferenced chunk flagged alreadyReturned; no reason is refused, a typed reason is audited", async () => {
      const q = figures(await quote(saleA.orderId));
      expect(q.chunks).toHaveLength(1);
      expect(q.chunks[0]).toMatchObject({
        sourceOrderId: null,
        pieces: PIECES,
        alreadyReturned: true,
      });

      const noReason = await capture(saleA.orderId, "STORE_CREDIT", saleA.orderId);
      expect(noReason.ok).toBe(false);
      expect(errOf((noReason as any).error)).toMatchObject({
        status: 400,
        body: { code: "INLINE_RETURN_ALREADY_RETURNED_REASON_REQUIRED" },
      });
      expect(await prisma.return.count({ where: { tenantId } })).toBe(1); // nothing written by the refusal

      const reason = `observe-${RUN}: customer sent it back again`;
      const withReason = await capture(saleA.orderId, "STORE_CREDIT", saleA.orderId, {
        alreadyReturnedReason: reason,
      });
      expect(withReason.ok ? "ok" : JSON.stringify(errOf((withReason as any).error))).toBe("ok");
      const newReturnId = (withReason as any).value.id;
      const audit = await prisma.auditLog.findMany({
        where: { tenantId, action: "inline_return.already_returned_credit", entityId: newReturnId },
      });
      expect(audit).toHaveLength(1); // one row per capture: that row is what makes it not silent
      expect(audit[0].userId).toBe(userId);
      expect(JSON.stringify(audit[0].meta)).toContain(reason);
      expect(JSON.stringify(audit[0].meta)).toContain(productId);
    }, 60_000);

    it("(d) INV-B's quote figures are unchanged by the memo being used there; only the payment flags move", async () => {
      const bAfter = figures(await quote(saleB.orderId));
      expect(bAfter.chunks).toEqual(bBefore.chunks);
      expect(bAfter.total).toBe(bBefore.total);
      expect(bAfter).toMatchObject({
        paidInFull: true,
        paidMethods: ["CREDIT_NOTE"],
        paidWithStoreCredit: true,
        canRefund: false,
      });
      expect(bBefore).toMatchObject({
        paidInFull: false,
        paidMethods: [],
        paidWithStoreCredit: false,
      });
    }, 60_000);

    it("(e) a return on INV-B, paid with credit: REFUND is 409, STORE_CREDIT succeeds (credit never turns into cash)", async () => {
      const refund = await capture(saleB.orderId, "REFUND", saleB.orderId);
      expect(refund.ok).toBe(false);
      expect(errOf((refund as any).error)).toMatchObject({
        status: 409,
        body: { code: "REFUND_PAID_WITH_STORE_CREDIT" },
      });
      const credit = await capture(saleB.orderId, "STORE_CREDIT", saleB.orderId);
      expect(credit.ok ? "ok" : JSON.stringify(errOf((credit as any).error))).toBe("ok");
      expect((credit as any).value.creditNoteId).toBeTruthy();
    }, 60_000);
  },
);
