/**
 * W-1494 (backlog row 28, "test all return paths"): the STANDARD return path (web /returns and the phone's returns/new +
 * driver stop return, all POST /returns -> approve -> receive -> processRefund) on REAL Postgres, held to the owner's rule:
 * a $100 sale with a $40 return leaves the customer owing $60 and holds $0 unapplied credit. The counter and the INLINE capture
 * (web RecordReturnAction, phone returns/inline) are pinned by counter-returns-proof.db.spec.ts R1-R4 and T1.
 *
 * Fixture: product P ($10 each), order O of 10 delivered, ONE SENT invoice $100 with no payment. Return 4 (EXCESS_ORDER, a restocking reason; DAMAGED never restocks by design).
 * Records per path: money moved, the cap (the charged price), the stock movement, and what the customer's open balance shows.
 *
 * Runs only under `npm run local:test:db`. Throwaway `qa-r28-<run>-<n>` tenants (assertTestTenant); acme placeholders only.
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

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

describeDb("W-1494: the STANDARD return path, $100 sale with a $40 return — real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let returns: ReturnsService;
  const tenantIds: string[] = [];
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
        {
          provide: NumberingService,
          useValue: {
            reserveNext: jest.fn().mockImplementation(async () => `CN-R28-${RUN}-${++cnSeq}`),
          },
        },
      ],
    }).compile();
    returns = mod.get(ReturnsService);
  });

  afterAll(async () => {
    const swallow = () => undefined;
    for (const tenantId of tenantIds) {
      const where = { where: { tenantId } };
      await prisma.stockMovement.deleteMany(where).catch(swallow);
      await prisma.invoicePayment.deleteMany(where).catch(swallow);
      await prisma.returnItem.deleteMany(where).catch(swallow);
      await prisma.return.deleteMany(where).catch(swallow);
      await prisma.creditNoteItem.deleteMany(where).catch(swallow);
      await prisma.creditNote.deleteMany(where).catch(swallow);
      await prisma.invoiceItem.deleteMany(where).catch(swallow);
      await prisma.invoice.deleteMany(where).catch(swallow);
      await prisma.orderItem.deleteMany(where).catch(swallow);
      await prisma.order.deleteMany(where).catch(swallow);
      await prisma.product.deleteMany(where).catch(swallow);
      await prisma.customer.deleteMany(where).catch(swallow);
      await prisma.auditLog.deleteMany(where).catch(swallow);
      await prisma.user.deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma?.$disconnect();
  });

  async function seed(label: string, charged = 10) {
    seq += 1;
    const slug = assertTestTenant(`qa-r28-${RUN}-${seq}-${label}`, "return-paths-w1494.db.spec.ts");
    const tenant = await prisma.tenant.create({ data: { slug, name: `r28 ${slug}` } });
    tenantIds.push(tenant.id);
    const tenantId = tenant.id;
    const staff = await prisma.user.create({
      data: {
        email: `op-${slug}@example.invalid`,
        username: `op-${slug}`,
        role: "OPERATOR",
        tenantId,
      },
    });
    const buyer = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const customer = await prisma.customer.create({
      data: { userId: buyer.id, businessName: `Acme ${label}`, contactName: "Acme", tenantId },
    });
    const product = await prisma.product.create({
      data: { tenantId, name: `Acme widget ${slug}`, unit: "each", pricePerUnit: 10 } as any,
    });
    const order = await prisma.order.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderNumber: `ORD-R28-${RUN}-${seq}`,
        subtotal: 10 * charged,
        tax: 0,
        total: 10 * charged,
        status: "DELIVERED",
      } as any,
    });
    const line = await prisma.orderItem.create({
      data: {
        tenantId,
        orderId: order.id,
        productId: product.id,
        name: product.name,
        position: 0,
        qty: 10,
        deliveredQty: 10,
        unitPrice: charged,
        subtotal: 10 * charged,
      } as any,
    });
    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderId: order.id,
        invoiceNumber: `INV-R28-${RUN}-${seq}`,
        status: "SENT",
        subtotal: 10 * charged,
        taxAmount: 0,
        total: 10 * charged,
      },
    });
    await prisma.invoiceItem.create({
      data: {
        tenantId,
        invoiceId: invoice.id,
        orderItemId: line.id,
        productId: product.id,
        description: "Acme widget",
        qty: 10,
        unitPrice: charged,
        subtotal: 10 * charged,
        ...(charged !== 10 ? { originalPrice: 10 } : {}),
      } as any,
    });
    return {
      tenantId,
      staffId: staff.id,
      customerId: customer.id,
      orderId: order.id,
      productId: product.id,
      invoiceId: invoice.id,
    };
  }
  type Seed = Awaited<ReturnType<typeof seed>>;

  /** POST /returns -> approve -> receive -> refund (store credit, the default), as the operator does it on web or phone. */
  async function returnFour(s: Seed) {
    return tenantCtx.run(s.tenantId, async () => {
      const ret: any = await returns.create(
        {
          orderId: s.orderId,
          reason: "EXCESS_ORDER",
          items: [{ productId: s.productId, qty: 4 }],
        } as any,
        s.staffId,
        "OPERATOR",
      );
      await returns.approve(ret.id);
      await returns.receive(ret.id, s.staffId, { restock: true });
      await returns.processRefund(ret.id);
      return ret.id as string;
    });
  }

  /** What the customer owes on the sale's invoice: total less settled (PAID) payments, CREDIT_NOTE rows included. */
  async function balanceOf(s: Seed) {
    const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: s.invoiceId } });
    const paid = await prisma.invoicePayment.findMany({
      where: { tenantId: s.tenantId, invoiceId: s.invoiceId, status: "PAID" },
    });
    return Number(inv.total) - paid.reduce((n, p) => n + Number(p.amount), 0);
  }

  it("P-S1) money and cap: one credit note of 40.00 (4 x the charged 10.00), sourced to the sale's invoice", async () => {
    const s = await seed("money");
    const returnId = await returnFour(s);
    const ret = await prisma.return.findUniqueOrThrow({ where: { id: returnId } });
    expect(ret.status).toBe("REFUNDED");
    const notes = await prisma.creditNote.findMany({ where: { tenantId: s.tenantId } });
    expect(notes).toHaveLength(1);
    expect(Number(notes[0].amount)).toBe(40);
    expect(notes[0].invoiceId).toBe(s.invoiceId);
  });

  it("P-S1b) cap is the charged price: a line sold on promotion at 8.00 (list 10.00) credits 4 x 8.00 = 32.00, never 40.00", async () => {
    const s = await seed("promo", 8);
    await returnFour(s);
    const note = await prisma.creditNote.findFirstOrThrow({ where: { tenantId: s.tenantId } });
    expect(Number(note.amount)).toBe(32);
  });

  it("P-S2) stock: one RETURN movement of +4 pieces under the return's reference", async () => {
    const s = await seed("stock");
    await returnFour(s);
    const moves = await prisma.stockMovement.findMany({
      where: { tenantId: s.tenantId, productId: s.productId },
    });
    expect(moves.map((m) => [m.type, Number(m.quantity)])).toEqual([["RETURN", 4]]);
  });

  it("P-S3) aging: the unpaid $100 sale owes $60 after the $40 return, with $0 unapplied credit (owner rule, row 28)", async () => {
    const s = await seed("aging");
    await returnFour(s);
    const note = await prisma.creditNote.findFirstOrThrow({ where: { tenantId: s.tenantId } });
    // Recorded together so one red run shows both halves of the wrong state.
    expect({
      owes: await balanceOf(s),
      unapplied: Number(note.amount) - Number(note.amountUsed),
    }).toEqual({
      owes: 60,
      unapplied: 0,
    });
  });
});
