/**
 * B1659 PR-B (panel 2026-12-04, test list B-2 .. B-5, B-10, B-14): invoice-line provenance on a real Postgres, through
 * the real InvoicesService over invoices written by the real `createInvoiceFromOrder`. Dummy figures only; every tenant
 * is a throwaway `qa-b1659b-<run>-<n>` slug approved by `assertTestTenant`, deleted in FK order in afterAll.
 *
 *   B-10  a relink moves no money and creates no order line: every InvoiceItem field but the link, every OrderItem,
 *         both totals byte-identical (the pure relink entry); plus a lost-links resync after an item is added
 *   B-14  reads never relink: GET, edit-preview and the translator's loadResyncInputs leave every InvoiceItem row
 *         unchanged, updatedAt included
 *   B-2   PATCH /invoices/:id with the web editor's body (no orderItemId): a new product row is linked to its new line
 *   B-3   a product swap on an existing row is linked again; the back-sync stamps a line it created
 *   B-4   two invoice lines on one order line: neither stamped
 *   B-5   part-billed order (not fully covered): no order line is created, an exact pair with an existing line is
 *         linked, a disagreeing pair is not; a second back-sync changes nothing
 */

jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({ getOrGenerate: jest.fn() })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { Test } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { InvoicesService } from "./invoices.service";
import { relinkExactPairs } from "./invoice-line-relink";
import { loadResyncInputs } from "./resync-plan";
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
import { entitlementAuthorityFromEntitlements } from "../testing/entitlement-authority-provider";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { EstimatesService } from "../estimates/estimates.service";
import { NumberingService } from "../import/numbering.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { assertTestTenant } from "../../../../scripts/lib/test-tenants.cjs";

const RUN = randomUUID().slice(0, 8);
const n = (v: unknown) => Number(v ?? 0);

describeDb("Invoice-line provenance (B1659 PR-B)", () => {
  let prisma: PrismaService;
  let ctx: TenantContextService;
  let svc: InvoicesService;
  const tenantIds: string[] = [];
  let seq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    ctx = new TenantContextService();
    prisma = new PrismaService(ctx);
    await prisma.$connect();
    const stub = (o: object) => ({ useValue: o });
    const mod = await Test.createTestingModule({
      providers: [
        InvoicesService,
        EstimatesService,
        NumberingService,
        RegulatedLedgerService,
        entitlementAuthorityFromEntitlements,
        { provide: PrismaService, useValue: prisma },
        { provide: SellingRestrictionsService, ...stub({ assertLinesSellable: jest.fn() }) },
        {
          provide: RouteFlowGateway,
          ...stub({ emitInvoiceUpdated: jest.fn(), emitOrderStatusChanged: jest.fn() }),
        },
        {
          provide: EmailService,
          ...stub({ sendInvoice: jest.fn(), isEmailConfigured: jest.fn() }),
        },
        { provide: InvoicePdfService, ...stub({ getOrGenerate: jest.fn() }) },
        {
          provide: SystemConfigService,
          ...stub({
            get: jest.fn().mockResolvedValue(null),
            getAll: jest.fn().mockResolvedValue({}),
          }),
        },
        {
          provide: AuthorizationGuardService,
          ...stub({
            assertAuthorizedOrThrow: jest.fn(),
            checkAuthorized: jest.fn().mockResolvedValue({ blocked: [] }),
          }),
        },
        {
          provide: CreditNotesService,
          ...stub({
            settleOrderCreditsInTx: jest.fn().mockResolvedValue({ applied: 0, unapplied: 0 }),
          }),
        },
        { provide: MessagingService, ...stub({ notify: jest.fn().mockResolvedValue([]) }) },
        { provide: StorageService, ...stub({ upload: jest.fn() }) },
        { provide: EntitlementsService, ...stub({ hasFlag: jest.fn().mockResolvedValue(false) }) },
        {
          provide: CommissionEngineService,
          ...stub({ syncInvoiceCommissionSafe: jest.fn(), syncOrderInvoices: jest.fn() }),
        },
      ],
    }).compile();
    svc = mod.get(InvoicesService);
  });

  afterAll(async () => {
    const swallow = () => undefined;
    for (const tenantId of tenantIds) {
      const where = { where: { tenantId } };
      for (const m of [
        "regulatedSalesLedger",
        "stockMovement",
        "invoicePayment",
        "invoiceItem",
        "invoice",
        "orderRevision",
        "orderItem",
        "order",
        "product",
        "customer",
        "user",
        "auditLog",
      ])
        await (prisma as any)[m].deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma?.$disconnect();
  });

  /** A CONFIRMED order of `prices.length` one-unit product lines, billed by the real createInvoiceFromOrder. */
  async function seed(label: string, prices: number[] = [5, 7], partial = false) {
    seq += 1;
    const slug = assertTestTenant(`qa-b1659b-${RUN}-${seq}`, "provenance-relink.db.spec.ts");
    const tenant = await prisma.tenant.create({ data: { slug, name: `B ${label}` } });
    const tenantId = tenant.id;
    tenantIds.push(tenantId);
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const customer = await prisma.customer.create({
      data: { userId: user.id, businessName: "acme", contactName: "acme", tenantId },
    });
    const total = prices.reduce((s, p) => s + p, 0);
    const order = await prisma.order.create({
      data: {
        tenantId,
        customerId: customer.id,
        status: "CONFIRMED",
        subtotal: total,
        tax: 0,
        total,
      },
    });
    const s = { tenantId, orderId: order.id, customerId: customer.id, lines: [] as string[] };
    for (const [i, p] of prices.entries()) s.lines.push(await addLine(s, `p${i + 1}`, p));
    // `partial`: the invoice bills only the first line, so the order is NOT fully covered (B-5's branch).
    const made: any = await in_(s, () =>
      partial
        ? svc.createPartialFromOrder(s.orderId, {
            items: [{ orderItemId: s.lines[0], qty: 1 }],
          } as any)
        : svc.createInvoiceFromOrder(s.orderId),
    );
    const inv = Array.isArray(made) ? made[0] : made;
    return { ...s, invoiceId: inv.id as string };
  }
  type S = Awaited<ReturnType<typeof seed>>;
  const in_ = <T>(s: { tenantId: string }, fn: () => Promise<T>) => ctx.run(s.tenantId, fn);

  async function addLine(s: { tenantId: string; orderId: string }, name: string, price: number) {
    const product = await prisma.product.create({
      data: { tenantId: s.tenantId, name, unit: "each", pricePerUnit: price },
    });
    const line = await prisma.orderItem.create({
      data: {
        tenantId: s.tenantId,
        orderId: s.orderId,
        productId: product.id,
        qty: 1,
        unitPrice: price,
        subtotal: price,
      },
    });
    return line.id;
  }
  const items = (s: S) =>
    prisma.invoiceItem.findMany({ where: { invoiceId: s.invoiceId }, orderBy: { id: "asc" } });
  const money = async (s: S) => {
    const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: s.invoiceId } });
    const ord = await prisma.order.findUniqueOrThrow({ where: { id: s.orderId } });
    return { invoice: n(inv.total), order: n(ord.total) };
  };
  const unlinkAll = (s: S) =>
    prisma.invoiceItem.updateMany({
      where: { invoiceId: s.invoiceId },
      data: { orderItemId: null },
    });

  /** Everything a relink must leave alone: each invoice row but its link and clock, each order line, both totals. */
  const untouched = async (s: S) => ({
    items: (await items(s)).map((r) => ({ ...r, orderItemId: null, updatedAt: null })),
    lines: (
      await prisma.orderItem.findMany({ where: { orderId: s.orderId }, orderBy: { id: "asc" } })
    ).map((l) => ({ ...l, updatedAt: null })),
    money: await money(s),
  });

  it("B-10: a relink moves no money and creates no order line (the pure relink entry)", async () => {
    const s = await seed("relink-pure");
    await unlinkAll(s);
    const before = await untouched(s);
    const linked = await in_(s, () =>
      prisma.tenantTransaction((tx: any) => relinkExactPairs(tx, s.orderId)),
    );
    expect(linked).toBe(2);
    // every InvoiceItem field but the link, every OrderItem (invoicedQty included), the order and invoice totals
    expect(await untouched(s)).toEqual(before);
    expect(before.lines).toHaveLength(2); // and no order line was created
    expect((await items(s)).map((r) => r.orderItemId).sort()).toEqual([...s.lines].sort());
  });

  it("B-10 follow-on: lost links, then an item added to the order: the edit reaches the invoice and every line is linked again", async () => {
    const s = await seed("relink");
    const before = await money(s);
    await unlinkAll(s);
    const added = await addLine(s, "p3", 9);
    await prisma.order.update({ where: { id: s.orderId }, data: { subtotal: 21, total: 21 } });
    const out = await in_(s, () => svc.resyncOrderInvoicesForEdit(s.orderId, 0));
    expect(out).not.toBeNull(); // before B1659 the unlinked lines made the partition bail
    const rows = await items(s);
    expect(rows.map((r) => r.orderItemId).sort()).toEqual([...s.lines, added].sort());
    expect((await money(s)).invoice).toBe(before.invoice + 9);
  });

  it("B-14: reads never relink (GET, edit-preview, and the translator's loadResyncInputs)", async () => {
    const s = await seed("reads");
    await unlinkAll(s);
    const before = await items(s); // every field, updatedAt included
    expect(before.every((r) => r.orderItemId === null)).toBe(true);
    await in_(s, () => svc.findOne(s.invoiceId));
    const body = {
      items: before.map((r) => ({
        id: r.id,
        productId: r.productId,
        description: r.description,
        qty: n(r.qty),
        unitPrice: n(r.unitPrice),
      })),
    };
    await in_(s, () => svc.previewEdit(s.invoiceId, body as any));
    await in_(s, () => loadResyncInputs(prisma.forTenant() as any, s.orderId));
    expect(await items(s)).toEqual(before);
  });

  /** A row as the web invoice editor sends it (edit page :696-703): an `id` only on existing rows, NO `orderItemId`. */
  const editorRow = (
    r: { id?: string; productId: string | null; description: string },
    qty: number,
    unitPrice: number,
  ) => ({
    ...(r.id ? { id: r.id } : {}),
    productId: r.productId,
    description: r.description,
    qty,
    unitPrice,
    taxRate: 0,
    discount: 0,
  });
  /** A DRAFT that mirrors an un-delivered order cannot be edited (400); the editor path needs a DELIVERED order. */
  const deliver = (s: S) =>
    prisma.order.update({ where: { id: s.orderId }, data: { status: "DELIVERED" } });
  const newProduct = (s: S, name: string, price: number) =>
    prisma.product.create({
      data: { tenantId: s.tenantId, name, unit: "each", pricePerUnit: price },
    });

  it("B-2: PATCH /invoices/:id with the web editor's body: a new product row ends up linked to the new order line (also C1-15's kept extra line)", async () => {
    const s = await seed("editor-new", [5]);
    await deliver(s);
    const extra = await newProduct(s, "extra", 4);
    const [row] = await items(s);
    await in_(s, () =>
      svc.update(s.invoiceId, {
        items: [
          editorRow(row, 1, 5),
          editorRow({ productId: extra.id, description: "extra" }, 1, 4),
        ],
      } as any),
    );
    const made = await prisma.orderItem.findFirst({
      where: { orderId: s.orderId, productId: extra.id },
    });
    expect(made).not.toBeNull(); // the order was fully covered, so the back-sync created the line
    const after = await items(s);
    expect(after.find((r) => r.productId === extra.id)!.orderItemId).toBe(made!.id);
    expect(after.find((r) => r.id === row.id)!.orderItemId).toBe(s.lines[0]);
    expect((await money(s)).order).toBe(9);
  });

  it("B-3: a product swap on an existing row is linked again", async () => {
    const s = await seed("editor-swap", [5, 7]);
    await deliver(s);
    const swap = await newProduct(s, "swap", 5);
    const [first, second] = [...(await items(s))].sort((a, b) => n(a.subtotal) - n(b.subtotal));
    await in_(s, () =>
      svc.update(s.invoiceId, {
        items: [
          editorRow({ id: first.id, productId: swap.id, description: "swap" }, 1, 5),
          editorRow(second, 1, 7),
        ],
      } as any),
    );
    const line = await prisma.orderItem.findFirst({
      where: { orderId: s.orderId, productId: swap.id, status: { not: "CANCELLED" } },
    });
    expect(line).not.toBeNull();
    const after = await items(s);
    expect(after.find((r) => r.id === first.id)!.orderItemId).toBe(line!.id); // the clear in invoice-edit-plan is healed
    expect(after.find((r) => r.id === second.id)!.orderItemId).toBe(second.orderItemId);
  });

  it("B-2 (service level): the back-sync stamps the one unlinked invoice line that matched an existing order line", async () => {
    const s = await seed("stamp-existing", [5]);
    await unlinkAll(s);
    await in_(s, () => svc.recomputeOrderFromInvoices(s.orderId));
    expect((await items(s)).map((r) => r.orderItemId)).toEqual([s.lines[0]]);
  });

  // B-5: a part-billed order is NOT fully covered, so the back-sync returns before its write loop (PR-G flips the first).
  it("B-5a: part-billed, a product added on the invoice creates no order line and stays unlinked", async () => {
    const s = await seed("part-a", [5, 7], true);
    const extra = await newProduct(s, "extra", 4);
    await prisma.invoiceItem.create({
      data: {
        tenantId: s.tenantId,
        invoiceId: s.invoiceId,
        productId: extra.id,
        description: "extra",
        qty: 1,
        unitPrice: 4,
        subtotal: 4,
      },
    });
    await in_(s, () => svc.recomputeOrderFromInvoices(s.orderId));
    expect(await prisma.orderItem.count({ where: { orderId: s.orderId } })).toBe(2);
    expect((await items(s)).find((r) => r.productId === extra.id)!.orderItemId).toBeNull();
  });

  it("B-5b: part-billed, an unlinked exact pair with an EXISTING order line is linked by the partial branch", async () => {
    const s = await seed("part-b", [5, 7], true);
    await unlinkAll(s);
    await in_(s, () => svc.recomputeOrderFromInvoices(s.orderId));
    expect((await items(s)).map((r) => r.orderItemId)).toEqual([s.lines[0]]);
    expect(await prisma.orderItem.count({ where: { orderId: s.orderId } })).toBe(2);
  });

  it("B-5c: part-billed, a disagreeing pair is not linked", async () => {
    const s = await seed("part-c", [5, 7], true);
    await prisma.invoiceItem.updateMany({
      where: { invoiceId: s.invoiceId },
      data: { orderItemId: null, unitPrice: 6, subtotal: 6 }, // the order line is 5.00
    });
    await in_(s, () => svc.recomputeOrderFromInvoices(s.orderId));
    expect((await items(s)).map((r) => r.orderItemId)).toEqual([null]);
    expect(await prisma.orderItem.count({ where: { orderId: s.orderId } })).toBe(2);
  });

  it("B-3/B-5 (full coverage): an invoice line with no order line creates one and is stamped with it; a second back-sync adds nothing", async () => {
    const s = await seed("stamp-created", [5]);
    const product = await prisma.product.create({
      data: { tenantId: s.tenantId, name: "extra", unit: "each", pricePerUnit: 4 },
    });
    await prisma.invoiceItem.create({
      data: {
        tenantId: s.tenantId,
        invoiceId: s.invoiceId,
        productId: product.id,
        description: "extra",
        qty: 1,
        unitPrice: 4,
        subtotal: 4,
      },
    });
    await in_(s, () => svc.recomputeOrderFromInvoices(s.orderId));
    const lines = await prisma.orderItem.findMany({ where: { orderId: s.orderId } });
    const made = lines.find((l) => l.productId === product.id)!;
    expect(made).toBeDefined();
    expect((await items(s)).find((r) => r.productId === product.id)!.orderItemId).toBe(made.id);
    const stamped = (await items(s)).map((r) => [r.id, r.orderItemId]);
    await in_(s, () => svc.recomputeOrderFromInvoices(s.orderId));
    expect(await prisma.orderItem.count({ where: { orderId: s.orderId } })).toBe(lines.length);
    expect((await items(s)).map((r) => [r.id, r.orderItemId])).toEqual(stamped);
  });

  it("B-4: two invoice lines on one new product are not stamped (L-426)", async () => {
    const s = await seed("two-lines", [5]);
    const product = await prisma.product.create({
      data: { tenantId: s.tenantId, name: "twice", unit: "each", pricePerUnit: 4 },
    });
    for (const qty of [1, 2])
      await prisma.invoiceItem.create({
        data: {
          tenantId: s.tenantId,
          invoiceId: s.invoiceId,
          productId: product.id,
          description: "twice",
          qty,
          unitPrice: 4,
          subtotal: 4 * qty,
        },
      });
    await in_(s, () => svc.recomputeOrderFromInvoices(s.orderId));
    const rows = (await items(s)).filter((r) => r.productId === product.id);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.orderItemId === null)).toBe(true);
  });
});
