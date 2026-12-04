/**
 * B1659 PR-C1 (panel 2026-12-04, test list C1-2 .. C1-22): "Update from order" on a real Postgres, through the real
 * InvoicesService, RegulatedLedgerService and UpdateFromOrderService. Dummy figures only; every tenant is a throwaway
 * `qa-b1659c1-<run>-<n>` slug approved by `assertTestTenant`, deleted in FK order in afterAll.
 *
 * The shape (the brief's 6791.00 vs 6440.00 case in dummy figures): 3 linked lines that match, 2 unlinked product
 * lines that each pair one order line but bill 120.00 against the order's 100.00, 2 order lines on no invoice, and a
 * taxable hand-added "Handling" 25.00 line.
 */

jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({ getOrGenerate: jest.fn() })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { Test } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { InvoicesService } from "./invoices.service";
import { UpdateFromOrderService } from "./update-from-order";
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
import { invoicesNeedReview } from "./invoice-partition";
import { assertTestTenant } from "../../../../scripts/lib/test-tenants.cjs";

const RUN = randomUUID().slice(0, 8);
const n = (v: unknown) => Number(v ?? 0);

describeDb("Update from order (B1659 PR-C1)", () => {
  let prisma: PrismaService;
  let ctx: TenantContextService;
  let svc: UpdateFromOrderService;
  let editor: InvoicesService;
  const settle = jest.fn().mockResolvedValue({ applied: 0, unapplied: 0 });
  const sendInvoice = jest.fn();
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
        UpdateFromOrderService,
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
        { provide: EmailService, ...stub({ sendInvoice, isEmailConfigured: jest.fn() }) },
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
        { provide: CreditNotesService, ...stub({ settleOrderCreditsInTx: settle }) },
        { provide: MessagingService, ...stub({ notify: jest.fn().mockResolvedValue([]) }) },
        { provide: StorageService, ...stub({ upload: jest.fn() }) },
        { provide: EntitlementsService, ...stub({ hasFlag: jest.fn().mockResolvedValue(false) }) },
        {
          provide: CommissionEngineService,
          ...stub({ syncInvoiceCommissionSafe: jest.fn(), syncOrderInvoices: jest.fn() }),
        },
      ],
    }).compile();
    svc = mod.get(UpdateFromOrderService);
    editor = mod.get(InvoicesService);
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
        "deliveryMutation",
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

  type Line = [qty: number, price: number, linked: boolean, onInvoice: boolean, invPrice?: number];
  /** o1..o3 match and linked; o4, o5 unlinked at 12.00 against 10.00; o6, o7 on no invoice; a taxable Handling line. */
  const SHAPE: Line[] = [
    [10, 5, true, true],
    [4, 2.5, true, true],
    [1, 30, true, true],
    [10, 10, false, true, 12],
    [10, 10, false, true, 12],
    [2, 7, false, false],
    [3, 3, false, false],
  ];

  async function seed(
    label: string,
    lines: Line[] = SHAPE,
    o: { status?: string; fee?: boolean } = {},
  ) {
    seq += 1;
    const slug = assertTestTenant(`qa-b1659c1-${RUN}-${seq}`, "update-from-order.db.spec.ts");
    const tenant = await prisma.tenant.create({ data: { slug, name: `C1 ${label}` } });
    const tenantId = tenant.id;
    tenantIds.push(tenantId);
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const customer = await prisma.customer.create({
      data: { userId: user.id, businessName: "acme", contactName: "acme", tenantId },
    });
    const orderSub = lines.reduce((s, [q, p]) => s + q * p, 0);
    const order = await prisma.order.create({
      data: {
        tenantId,
        customerId: customer.id,
        status: (o.status ?? "CONFIRMED") as any,
        subtotal: orderSub,
        tax: 0,
        total: orderSub,
      },
    });
    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderId: order.id,
        invoiceNumber: `INV-C1-${RUN}-${seq}`,
        status: "DRAFT",
        subtotal: 0,
        total: 0,
      },
    });
    const ids: { line: string; item: string | null; product: string }[] = [];
    let invSub = 0;
    for (const [i, [qty, price, linked, onInvoice, invPrice]] of lines.entries()) {
      const product = await prisma.product.create({
        data: { tenantId, name: `p${i + 1}`, unit: "each", pricePerUnit: price },
      });
      const line = await prisma.orderItem.create({
        data: {
          tenantId,
          orderId: order.id,
          productId: product.id,
          qty,
          unitPrice: price,
          subtotal: qty * price,
          invoicedQty: onInvoice ? qty : 0,
        },
      });
      let item: string | null = null;
      if (onInvoice) {
        const p = invPrice ?? price;
        invSub += qty * p;
        item = (
          await prisma.invoiceItem.create({
            data: {
              tenantId,
              invoiceId: invoice.id,
              orderItemId: linked ? line.id : null,
              productId: product.id,
              description: `p${i + 1}`,
              qty,
              unitPrice: p,
              subtotal: qty * p,
            },
          })
        ).id;
      }
      ids.push({ line: line.id, item, product: product.id });
    }
    let feeId: string | null = null;
    let tax = 0;
    if (o.fee !== false) {
      feeId = (
        await prisma.invoiceItem.create({
          data: {
            tenantId,
            invoiceId: invoice.id,
            description: "Handling",
            qty: 1,
            unitPrice: 25,
            subtotal: 25,
            taxRate: 0.1,
          },
        })
      ).id;
      invSub += 25;
      tax = 2.5;
    }
    await prisma.invoice.update({
      where: { id: invoice.id },
      data: { subtotal: invSub, taxAmount: tax, total: invSub + tax },
    });
    return {
      tenantId,
      orderId: order.id,
      invoiceId: invoice.id,
      customerId: customer.id,
      ids,
      feeId,
    };
  }

  type S = Awaited<ReturnType<typeof seed>>;
  const as = <T>(s: S, fn: () => Promise<T>) => ctx.run(s.tenantId, fn);
  const preview = (s: S, choices?: Record<string, any>) =>
    as(s, () => svc.preview(s.invoiceId, choices));
  const all = (s: S, c: string, keys = [3, 4]) =>
    Object.fromEntries(keys.map((i) => [`order:${s.ids[i].line}`, c]));
  async function applyAll(s: S, choices: Record<string, any>, over: Record<string, unknown> = {}) {
    const p = await preview(s, choices);
    return as(s, () =>
      svc.apply(
        s.invoiceId,
        {
          choices,
          expectedUpdatedAt: p.updatedAt,
          expectedNewTotal: p.newInvoiceTotal!,
          expectedOrderTotal: p.orderTotalAfter!,
          ...over,
        } as any,
        null,
      ),
    );
  }
  const snapshot = async (s: S) => ({
    invoice: await prisma.invoice.findUniqueOrThrow({
      where: { id: s.invoiceId },
      include: { items: true },
    }),
    lines: await prisma.orderItem.findMany({
      where: { orderId: s.orderId },
      orderBy: { id: "asc" },
    }),
    audits: await prisma.auditLog.count({ where: { tenantId: s.tenantId } }),
  });

  it("C1-1/C1-18: the preview classifies, preselects nothing and writes nothing", async () => {
    const s = await seed("preview");
    const before = await snapshot(s);
    const p = await preview(s);
    expect(p.rows.map((r) => r.kind).sort()).toEqual(
      ["DIFFERS", "DIFFERS", "KEPT_FEE", "MATCH", "MATCH", "MATCH", "WILL_ADD", "WILL_ADD"].sort(),
    );
    expect(p.newInvoiceTotal).toBeNull();
    expect(p.orderTotalAfter).toBeNull();
    const full = await preview(s, all(s, "KEEP_INVOICE"));
    expect(full.newInvoiceTotal).not.toBeNull();
    expect(await snapshot(s)).toEqual(before);
  });

  it("C1-2/C1-22: Keep invoice keeps 120.00, writes it back to the order line, links and adds the rest", async () => {
    const s = await seed("keep");
    const p = await preview(s, all(s, "KEEP_INVOICE"));
    const res = await applyAll(s, all(s, "KEEP_INVOICE"));
    const after = await snapshot(s);
    for (const i of [3, 4]) {
      const item = after.invoice.items.find((it) => it.id === s.ids[i].item)!;
      expect(n(item.subtotal)).toBe(120);
      expect(item.orderItemId).toBe(s.ids[i].line);
      expect(n(after.lines.find((l) => l.id === s.ids[i].line)!.subtotal)).toBe(120);
    }
    for (const i of [5, 6])
      expect(after.invoice.items.some((it) => it.orderItemId === s.ids[i].line)).toBe(true);
    const order = await prisma.order.findUniqueOrThrow({ where: { id: s.orderId } });
    expect(res.orderTotal).toBe(n(order.total));
    expect(p.orderTotalAfter).toBe(n(order.total)); // C1-22: the preview's figure is the apply's
    expect(await as(s, () => invoicesNeedReview(prisma.forTenant(), s.orderId))).toBe(false);
  });

  it("C1-3: Use order copies the order line's stored subtotal and leaves the order lines' money alone", async () => {
    const s = await seed("use");
    const before = await snapshot(s);
    await applyAll(s, all(s, "USE_ORDER"));
    const after = await snapshot(s);
    for (const i of [3, 4]) {
      const item = after.invoice.items.find((it) => it.orderItemId === s.ids[i].line)!;
      expect(n(item.subtotal)).toBe(100);
    }
    for (const l of before.lines)
      expect(n(after.lines.find((x) => x.id === l.id)!.subtotal)).toBe(n(l.subtotal));
    expect(after.audits).toBe(before.audits + 1); // one revision row
  });

  it("C1-4: a missing choice writes nothing", async () => {
    const s = await seed("missing");
    const before = await snapshot(s);
    const p = await preview(s);
    const err = await as(s, () =>
      svc.apply(
        s.invoiceId,
        {
          choices: all(s, "KEEP_INVOICE", [3]),
          expectedUpdatedAt: p.updatedAt,
          expectedNewTotal: 0,
          expectedOrderTotal: 0,
        },
        null,
      ),
    ).catch((e: any) => e.getResponse());
    expect(err).toMatchObject({
      code: "UPDATE_FROM_ORDER_CHOICE_MISSING",
      keys: [`order:${s.ids[4].line}`],
    });
    expect(await snapshot(s)).toEqual(before);
  });

  it("C1-5: a stale expected total, updatedAt or order total writes nothing", async () => {
    const s = await seed("stale");
    const before = await snapshot(s);
    const c = all(s, "KEEP_INVOICE");
    const p = await preview(s, c);
    for (const over of [
      { expectedNewTotal: p.newInvoiceTotal! + 0.01 },
      { expectedOrderTotal: p.orderTotalAfter! + 0.01 },
      { expectedUpdatedAt: new Date(Date.parse(p.updatedAt) - 1000).toISOString() },
    ]) {
      const err = await applyAll(s, c, over).catch((e: any) => e.getResponse());
      expect(err).toMatchObject({ code: "UPDATE_FROM_ORDER_STALE" });
    }
    expect(await snapshot(s)).toEqual(before);
  });

  it("C1-6: beside a sent partial of 6, the draft bills the remaining 4 and invoicedQty is the sum", async () => {
    const s = await seed("partial", [[10, 5, true, true]], { fee: false });
    await prisma.invoiceItem.updateMany({ where: { invoiceId: s.invoiceId }, data: { qty: 10 } });
    const sent = await prisma.invoice.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        orderId: s.orderId,
        invoiceNumber: `INV-C1S-${RUN}-${seq}`,
        status: "SENT",
        subtotal: 30,
        total: 30,
        items: {
          create: [
            {
              tenantId: s.tenantId,
              orderItemId: s.ids[0].line,
              productId: s.ids[0].product,
              description: "p1",
              qty: 6,
              unitPrice: 5,
              subtotal: 30,
            },
          ],
        },
      },
      include: { items: true },
    });
    await applyAll(s, all(s, "USE_ORDER", [0]));
    const draft = await prisma.invoiceItem.findMany({ where: { invoiceId: s.invoiceId } });
    expect(draft.map((d) => n(d.qty))).toEqual([4]);
    expect(n(draft[0].subtotal)).toBe(20);
    const line = await prisma.orderItem.findUniqueOrThrow({ where: { id: s.ids[0].line } });
    expect(n(line.invoicedQty)).toBe(10);
    const sentAfter = await prisma.invoice.findUniqueOrThrow({
      where: { id: sent.id },
      include: { items: true },
    });
    expect(sentAfter.updatedAt).toEqual(sent.updatedAt);
    expect(n(sentAfter.items[0].qty)).toBe(6);
  });

  /** A SENT sibling of the order billing one unlinked line of `productId`. */
  const sentSibling = (s: S, productId: string, qty: number, linkTo: string | null = null) =>
    prisma.invoice.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        orderId: s.orderId,
        invoiceNumber: `INV-C1U-${RUN}-${seq}`,
        status: "SENT",
        subtotal: qty * 5,
        total: qty * 5,
        items: {
          create: [
            {
              tenantId: s.tenantId,
              orderItemId: linkTo,
              productId,
              description: "p1",
              qty,
              unitPrice: 5,
              subtotal: qty * 5,
            },
          ],
        },
      },
    });

  it("C1-6b: an unlinked SENT partial of 6 means the draft bills 4", async () => {
    const s = await seed("unlinked", [[10, 5, false, true]], { fee: false });
    await sentSibling(s, s.ids[0].product, 6);
    const before = await snapshot(s);
    const p = await preview(s, all(s, "USE_ORDER", [0]));
    expect(p.rows).toMatchObject([{ kind: "DIFFERS", billedElsewhere: 6, order: { qty: 4 } }]);
    await applyAll(s, all(s, "USE_ORDER", [0]));
    const draft = await prisma.invoiceItem.findMany({ where: { invoiceId: s.invoiceId } });
    expect(draft.map((d) => n(d.qty))).toEqual([4]);
    const after = await snapshot(s);
    const line = after.lines.find((l) => l.id === s.ids[0].line)!;
    expect(n(line.invoicedQty)).toBe(10);
    expect(n(line.qty)).toBe(10); // never restated to 16
    expect(n(after.lines[0].subtotal)).toBe(n(before.lines[0].subtotal));
    const order = await prisma.order.findUniqueOrThrow({ where: { id: s.orderId } });
    expect(n(order.total)).toBe(50);
  });

  it("C1-6c: an ambiguous unlinked sibling line refuses UNLINKED_ELSEWHERE", async () => {
    const s = await seed("ambiguous", [[10, 5, false, true]], { fee: false });
    await prisma.orderItem.create({
      data: {
        tenantId: s.tenantId,
        orderId: s.orderId,
        productId: s.ids[0].product,
        qty: 2,
        unitPrice: 5,
        subtotal: 10,
      },
    }); // the product is now on two live order lines
    await sentSibling(s, s.ids[0].product, 6);
    const before = await snapshot(s);
    expect((await preview(s)).refusal).toMatchObject({
      reason: "UNLINKED_ELSEWHERE",
      nextStep: "OPEN_INVOICE",
    });
    const err = await applyAll(s, {}).catch((e: any) => e.getResponse());
    expect(err).toMatchObject({
      code: "UPDATE_FROM_ORDER_NOT_ALLOWED",
      reason: "UNLINKED_ELSEWHERE",
    });
    expect(await snapshot(s)).toEqual(before);
  });

  it("C1-6d: a line linked to a cancelled order line is relinked to its live replacement", async () => {
    const s = await seed("dead", [[10, 5, true, true]], { fee: false });
    const l2 = await prisma.orderItem.create({
      data: {
        tenantId: s.tenantId,
        orderId: s.orderId,
        productId: s.ids[0].product,
        qty: 10,
        unitPrice: 5,
        subtotal: 50,
      },
    });
    await prisma.orderItem.update({
      where: { id: s.ids[0].line },
      data: { status: "CANCELLED" as any },
    });
    await applyAll(s, {});
    const item = await prisma.invoiceItem.findFirstOrThrow({ where: { invoiceId: s.invoiceId } });
    expect(item.orderItemId).toBe(l2.id);
    const after = await prisma.orderItem.findMany({ where: { orderId: s.orderId } });
    expect(n(after.find((l) => l.id === l2.id)!.invoicedQty)).toBe(10);
    expect(after.find((l) => l.id === s.ids[0].line)!.status).toBe("CANCELLED");
    const order = await prisma.order.findUniqueOrThrow({ where: { id: s.orderId } });
    expect(n(order.total)).toBe(50);
  });

  it("C1-7: a lone 6-of-10 partial is not expanded by default; Keep leaves 6 and an open remainder", async () => {
    const s = await seed("lone", [[10, 5, true, true]], { fee: false });
    await prisma.invoiceItem.updateMany({
      where: { invoiceId: s.invoiceId },
      data: { qty: 6, subtotal: 30 },
    });
    const p = await preview(s);
    expect(p.rows).toMatchObject([{ kind: "DIFFERS", choice: null }]);
    await applyAll(s, all(s, "KEEP_INVOICE", [0]));
    const line = await prisma.orderItem.findUniqueOrThrow({ where: { id: s.ids[0].line } });
    expect([n(line.qty), n(line.invoicedQty)]).toEqual([10, 6]);
  });

  it("C1-8: a taxable hand-added fee line survives with its tax", async () => {
    const s = await seed("fee");
    const fee = await prisma.invoiceItem.findUniqueOrThrow({ where: { id: s.feeId! } });
    await applyAll(s, all(s, "USE_ORDER"));
    const after = await prisma.invoice.findUniqueOrThrow({
      where: { id: s.invoiceId },
      include: { items: true },
    });
    const kept = after.items.find((it) => it.id === s.feeId)!;
    // W-1187 restamps its slot (position, updatedAt); every figure and its tax stay as they were
    const figures = (r: any) => ({ ...r, position: null, updatedAt: null });
    expect(figures(kept)).toEqual(figures(fee));
    expect(n(after.taxAmount)).toBeCloseTo(2.5, 2);
    // goods 50 + 10 + 30 + 100 + 100 + 14 + 9 = 313, the fee 25, its tax 2.50
    expect(n(after.total)).toBeCloseTo(340.5, 2);
  });

  it("C1-8b: an exempt customer's kept line levy is zeroed on the row", async () => {
    const s = await seed("exempt");
    await prisma.customer.update({ where: { id: s.customerId }, data: { isTaxExempt: true } });
    await prisma.invoiceItem.update({ where: { id: s.feeId! }, data: { categoryTaxAmount: 3 } });
    await applyAll(s, all(s, "USE_ORDER"));
    const after = await prisma.invoice.findUniqueOrThrow({
      where: { id: s.invoiceId },
      include: { items: true },
    });
    expect(n(after.items.find((it) => it.id === s.feeId)!.categoryTaxAmount)).toBe(0);
    const rows = after.items.reduce((t, it) => t + n(it.subtotal) + n(it.categoryTaxAmount), 0);
    expect(n(after.total)).toBeCloseTo(rows, 2);
  });

  it.each([
    ["a PAID cash row", { method: "CASH", status: "PAID" }],
    ["a CREDIT_NOTE row of 100.00", { method: "CREDIT_NOTE", status: "PAID" }],
    ["a check in DRAFT", { method: "CHECK", status: "DRAFT" }],
    ["a pending check", { method: "CHECK", status: "PENDING" }],
  ])("C1-9: %s refuses with reason PAYMENT and the next step", async (_n, pay) => {
    const s = await seed("pay");
    await prisma.invoicePayment.create({
      data: { tenantId: s.tenantId, invoiceId: s.invoiceId, amount: 100, ...(pay as any) },
    });
    const before = await snapshot(s);
    expect((await preview(s)).refusal).toMatchObject({
      reason: "PAYMENT",
      nextStep: "OPEN_PAYMENTS",
    });
    const err = await applyAll(s, all(s, "USE_ORDER")).catch((e: any) => e.getResponse());
    expect(err).toMatchObject({ code: "UPDATE_FROM_ORDER_NOT_ALLOWED", reason: "PAYMENT" });
    expect(await snapshot(s)).toEqual(before);
  });

  it.each([
    ["not a draft", { status: "SENT" }, "NOT_DRAFT"],
    ["no order", { orderId: null }, "NO_ORDER"],
  ])("C1-10: %s refuses", async (_n, patch, reason) => {
    const s = await seed("refuse");
    await prisma.invoice.update({ where: { id: s.invoiceId }, data: patch as any });
    expect((await preview(s)).refusal).toMatchObject({ reason });
  });

  it("C1-10: a written-off sibling refuses", async () => {
    const s = await seed("wo");
    await prisma.invoice.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        orderId: s.orderId,
        invoiceNumber: `INV-C1W-${RUN}-${seq}`,
        status: "WRITTEN_OFF",
        subtotal: 1,
        total: 1,
      },
    });
    expect((await preview(s)).refusal).toMatchObject({ reason: "WRITTEN_OFF" });
  });

  it("C1-11: OUT_FOR_DELIVERY with deliveredQty 6 of 10 and no evidence bills 10 (order basis)", async () => {
    const s = await seed("basis", [[10, 5, true, false]], {
      status: "OUT_FOR_DELIVERY",
      fee: false,
    });
    await prisma.orderItem.update({ where: { id: s.ids[0].line }, data: { deliveredQty: 6 } });
    const p = await preview(s);
    expect(p.rows).toMatchObject([{ kind: "WILL_ADD", order: { qty: 10 } }]);
  });

  it("C1-18b: apply and a concurrent invoice-edit save on the same draft serialize", async () => {
    const s = await seed("race", SHAPE, { status: "DELIVERED" }); // an undelivered order mirrors its draft: no editor save
    const c = all(s, "KEEP_INVOICE");
    const p = await preview(s, c);
    const rows = await prisma.invoiceItem.findMany({ where: { invoiceId: s.invoiceId } });
    const items = rows.map((r) => ({
      id: r.id,
      productId: r.productId ?? undefined,
      orderItemId: r.orderItemId ?? undefined,
      description: r.description,
      qty: n(r.qty) + (r.id === s.ids[0].item ? 1 : 0),
      unitPrice: n(r.unitPrice),
      taxRate: n(r.taxRate),
    }));
    const [a, b] = await Promise.allSettled([
      applyAll(s, c),
      as(s, () => editor.update(s.invoiceId, { items, expectedUpdatedAt: p.updatedAt } as any)),
    ]);
    const failed = [a, b].filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(failed.length).toBeLessThanOrEqual(1);
    for (const f of failed) expect(f.reason?.getStatus?.()).toBe(409); // STALE or a clean conflict, never a timeout
    const inv = await prisma.invoice.findUniqueOrThrow({
      where: { id: s.invoiceId },
      include: { items: true },
    });
    const sum = inv.items.reduce((t, it) => t + n(it.subtotal), 0);
    expect(n(inv.total)).toBeCloseTo(sum + n(inv.taxAmount) + n(inv.shippingFee), 2);
    const order = await prisma.order.findUniqueOrThrow({ where: { id: s.orderId } });
    if (a.status === "fulfilled") expect(n(order.total)).toBe(a.value.orderTotal);
  });

  it("C1-12/C1-16: counters, stock, credits, and it never sends", async () => {
    const s = await seed("counters");
    await prisma.invoice.update({ where: { id: s.invoiceId }, data: { sentAt: new Date() } });
    const moves = await prisma.stockMovement.count({ where: { tenantId: s.tenantId } });
    const c = all(s, "USE_ORDER");
    const p = await preview(s, c);
    settle.mockClear(); // the preview's rolled-back dry run settles too
    sendInvoice.mockClear();
    const res = await as(s, () =>
      svc.apply(
        s.invoiceId,
        {
          choices: c,
          expectedUpdatedAt: p.updatedAt,
          expectedNewTotal: p.newInvoiceTotal!,
          expectedOrderTotal: p.orderTotalAfter!,
        },
        null,
      ),
    );
    expect(res.previouslySent).toBe(true);
    const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: s.invoiceId } });
    expect(inv.status).toBe("DRAFT");
    expect(sendInvoice).not.toHaveBeenCalled();
    expect(settle).toHaveBeenCalledTimes(1);
    expect(await prisma.stockMovement.count({ where: { tenantId: s.tenantId } })).toBe(moves);
    for (const l of await prisma.orderItem.findMany({ where: { orderId: s.orderId } }))
      expect(n(l.invoicedQty)).toBe(n(l.qty));
  });
});
