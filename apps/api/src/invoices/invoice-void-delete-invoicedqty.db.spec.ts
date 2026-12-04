/**
 * B1659 F2 (panel brief lens-0710, F-4 / F-T5; real Postgres): after a void or a delete of an order-linked invoice, the
 * order's `invoicedQty` equals what the REMAINING live (non-VOID) invoices bill on each live line, by C1's ONE pairing
 * rule (`pairOf`). The old release looked only at the voided invoice's own lines and matched by link or product, so a
 * line that C1 pairs by NAME (a custom line, no product, no link) was never released and its qty stayed "invoiced" with
 * no live invoice behind it: the remainder could not be billed again.
 *
 *   F-T5a  void a SENT invoice that carries an unlinked custom line: the custom order line is released (0), the line the
 *          other live invoice bills keeps its qty.
 *   F-T5b  delete a DRAFT that carries the same unlinked custom line: same result.
 *   F-T5c  control: voiding the OTHER invoice (the linked one) releases only its line; the unlinked custom line is
 *          still billed by the remaining invoice and keeps its qty.
 *   F-T5d  void never refuses: a drifted counter (a line holding MORE than the invoices bill) is repaired by the void,
 *          not refused.
 *
 * Runs only under `npm run local:test:db`. Every tenant is a throwaway `qa-b1659f2-<run>` slug approved by
 * `assertTestTenant`. Dummy data only.
 */
import { randomUUID } from "crypto";
import { Logger } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { InvoicesService } from "./invoices.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

describeDb("B1659 F2: void and delete re-derive the order's invoicedQty (real Postgres)", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let invoices: InvoicesService;
  const tenantIds: string[] = [];
  let seq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    // Object.create bypasses Nest DI (the invoice-void-audit.db.spec.ts pattern): prisma is the REAL connected service,
    // so each method runs its real transaction. Unknown collaborators answer any method with a no-op.
    const anyMethod = new Proxy(
      {},
      { get: (_t, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : jest.fn()) },
    );
    const creditNotes = new CreditNotesService(
      prisma,
      anyMethod as any,
      anyMethod as any,
      { syncInvoiceCommissionSafe: async () => undefined } as any,
      anyMethod as any,
    );
    invoices = Object.assign(Object.create(InvoicesService.prototype), {
      prisma,
      creditNotes,
      ledger: anyMethod,
      gateway: anyMethod,
      commissionEngine: anyMethod,
      sellingRestrictions: anyMethod,
      logger: new Logger("b1659f2-invoices"),
    });
  });

  afterAll(async () => {
    const swallow = () => undefined;
    for (const tenantId of tenantIds) {
      const where = { where: { tenantId } };
      await prisma.invoicePayment.deleteMany(where).catch(swallow);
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

  /**
   * One throwaway tenant: a DELIVERED order with a product line L1 (qty 10) and a custom line C ("Setup fee", qty 3, no
   * product). Invoice A bills L1 x 6, linked. Invoice B (`bStatus`) bills C x 3 with NO link and no product: the shape
   * C1's pairing attributes to C by name. The counters are what C1 derives: L1 6, C 3.
   */
  async function seed(label: string, bStatus: "SENT" | "DRAFT", counters = { l1: 6, c: 3 }) {
    seq += 1;
    const slug = assertTestTenant(
      `qa-b1659f2-${RUN}-${seq}-${label}`,
      "invoice-void-delete-invoicedqty.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: `B1659F2 ${slug}` } });
    tenantIds.push(tenant.id);
    const tenantId = tenant.id;
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "TENANT_ADMIN", tenantId },
    });
    const customer = await prisma.customer.create({
      data: { userId: user.id, businessName: `c ${label}`, contactName: `c ${label}`, tenantId },
    });
    const product = await prisma.product.create({
      data: { tenantId, name: `P ${slug}`, unit: "each", pricePerUnit: 10, currentStock: 50 },
    });
    const order = await prisma.order.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderNumber: `ORD-B1659F2-${RUN}-${seq}`,
        status: "DELIVERED",
        subtotal: 130,
        tax: 0,
        total: 130,
      } as any,
    });
    const l1 = await prisma.orderItem.create({
      data: {
        tenantId,
        orderId: order.id,
        productId: product.id,
        name: product.name,
        qty: 10,
        deliveredQty: 10,
        invoicedQty: counters.l1,
        unitPrice: 10,
        subtotal: 100,
      } as any,
    });
    const custom = await prisma.orderItem.create({
      data: {
        tenantId,
        orderId: order.id,
        productId: null,
        name: "Setup fee",
        qty: 3,
        deliveredQty: 3,
        invoicedQty: counters.c,
        unitPrice: 10,
        subtotal: 30,
      } as any,
    });
    const mk = async (n: string, status: "SENT" | "DRAFT", total: number) =>
      prisma.invoice.create({
        data: {
          tenantId,
          customerId: customer.id,
          orderId: order.id,
          invoiceNumber: `INV-B1659F2-${RUN}-${seq}-${n}`,
          status,
          subtotal: total,
          taxAmount: 0,
          total,
        },
      });
    const invA = await mk("A", "SENT", 60);
    await prisma.invoiceItem.create({
      data: {
        tenantId,
        invoiceId: invA.id,
        orderItemId: l1.id,
        productId: product.id,
        description: product.name,
        qty: 6,
        unitPrice: 10,
        subtotal: 60,
      },
    });
    const invB = await mk("B", bStatus, 30);
    await prisma.invoiceItem.create({
      data: {
        tenantId,
        invoiceId: invB.id,
        orderItemId: null, // lost its link: C1 pairs it to the custom line by name
        productId: null,
        description: "Setup fee",
        qty: 3,
        unitPrice: 10,
        subtotal: 30,
      },
    });
    const jwt = {
      sub: user.id,
      username: slug,
      role: "TENANT_ADMIN" as any,
      status: "ACTIVE" as any,
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    };
    return { tenantId, orderId: order.id, l1: l1.id, c: custom.id, invA, invB, jwt };
  }
  type Seed = Awaited<ReturnType<typeof seed>>;

  const counters = async (s: Seed) => ({
    l1: Number(
      (await prisma.orderItem.findUniqueOrThrow({ where: { id: s.l1 } })).invoicedQty ?? 0,
    ),
    c: Number((await prisma.orderItem.findUniqueOrThrow({ where: { id: s.c } })).invoicedQty ?? 0),
  });
  const voidIt = (s: Seed, id: string) =>
    tenantCtx.run(s.tenantId, () => invoices.voidInvoice(id, s.jwt as any, {} as any));

  it("F-T5a: voiding a SENT invoice that carries an unlinked order-like line leaves invoicedQty equal to what the remaining live invoices bill", async () => {
    const s = await seed("void", "SENT");
    await voidIt(s, s.invB.id);
    // Wrong value on master: { l1: 6, c: 3 }, the custom line stays "invoiced" with no live invoice behind it.
    expect(await counters(s)).toEqual({ l1: 6, c: 0 });
  });

  it("F-T5b: deleting a DRAFT that carries an unlinked order-like line leaves invoicedQty equal to what the remaining live invoices bill", async () => {
    const s = await seed("delete", "DRAFT");
    await tenantCtx.run(s.tenantId, () => invoices.deleteInvoice(s.invB.id, s.jwt as any));
    expect(await prisma.invoice.findUnique({ where: { id: s.invB.id } })).toBeNull();
    expect(await counters(s)).toEqual({ l1: 6, c: 0 });
  });

  it("F-T5c control: voiding the linked invoice releases only its own line; the unlinked line is still billed by the other one", async () => {
    const s = await seed("control", "SENT");
    await voidIt(s, s.invA.id);
    expect(await counters(s)).toEqual({ l1: 0, c: 3 });
  });

  it("F-T5d never a refusal: a drifted counter (more than the live invoices bill) is repaired by the void", async () => {
    const s = await seed("drift", "SENT", { l1: 9, c: 3 }); // L1 holds 9, invoice A bills 6
    await voidIt(s, s.invB.id);
    expect(await counters(s)).toEqual({ l1: 6, c: 0 });
  });
});
