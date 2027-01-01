/**
 * IF-2b (PR 12b; decision record 2026-12-01 invoice-first, section 6 "PR 12b" and section 11): the `invoice.revised`
 * audit row IS the revision record. On a REAL Postgres:
 *   - both writers (the order-edit restatement and the issued-invoice edit) store full before/after values, header
 *     fields as values;
 *   - `GET /invoices/:id/revisions` (the service read behind it) lists the rows oldest first, numbered 1, 2, 3;
 *   - the invoice read's `revisionCount` counts money edits only;
 *   - an edit made under a support session names the support user;
 *   - another tenant's invoice is a 404.
 * The permission (403) is proven at the guard in `invoice-revisions.route.spec.ts`.
 *
 * Collected only by `jest.db.config.js`. Every tenant is a throwaway `qa-if2b-<run>-<n>` slug approved by
 * `assertTestTenant`, deleted in afterAll. Acme dummy data only.
 */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({ getOrGenerate: jest.fn() })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { Test } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { InvoicesService } from "./invoices.service";
import { auditRestatement } from "./invoice-audit";
import { saveInvoiceAddresses } from "./invoice-addresses";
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
import { runWithImpersonation } from "../tenant/impersonation-context";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const DUE = new Date("2099-12-31T00:00:00.000Z"); // far ahead: once past, a SENT invoice reads OVERDUE
const stub = (v: object) => ({ useValue: v });

describeDb("IF-2b: the invoice revision record (real Postgres)", () => {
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
    const mod = await Test.createTestingModule({
      providers: [
        InvoicesService,
        EstimatesService,
        NumberingService,
        RegulatedLedgerService,
        entitlementAuthorityFromEntitlements,
        { provide: PrismaService, useValue: prisma },
        { provide: SellingRestrictionsService, ...stub({ assertLinesSellable: jest.fn() }) },
        { provide: RouteFlowGateway, ...stub({ emitInvoiceUpdated: jest.fn() }) },
        { provide: EmailService, ...stub({ isEmailConfigured: jest.fn() }) },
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
          ...stub({ checkAuthorized: jest.fn().mockResolvedValue({ blocked: [] }) }),
        },
        {
          provide: CreditNotesService,
          ...stub({
            settleOrderCreditsInTx: jest.fn().mockResolvedValue({ applied: 0, unapplied: 0 }),
            releaseInvoiceCreditsInTx: jest.fn().mockResolvedValue([]),
          }),
        },
        { provide: MessagingService, ...stub({ notify: jest.fn(), notifyEvent: jest.fn() }) },
        { provide: StorageService, ...stub({}) },
        { provide: EntitlementsService, ...stub({ hasFlag: jest.fn().mockResolvedValue(false) }) },
        {
          provide: CommissionEngineService,
          ...stub({ syncInvoiceCommissionSafe: jest.fn(), syncOrderInvoices: jest.fn() }),
        },
      ],
    }).compile();
    invoices = mod.get(InvoicesService);
  });

  afterAll(async () => {
    const swallow = () => undefined; // a failed cleanup never masks a test's result
    for (const tenantId of tenantIds) {
      const where = { where: { tenantId } };
      for (const m of ["regulatedSalesLedger", "invoicePayment", "invoiceItem", "invoice"])
        await (prisma as any)[m].deleteMany(where).catch(swallow);
      for (const m of [
        "orderItem",
        "order",
        "product",
        "customerAddress",
        "customer",
        "auditLog",
        "user",
      ])
        await (prisma as any)[m].deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma?.$disconnect();
  });

  /** One SENT invoice of one line (10 x 10.00 = 100.00), order-linked (a DELIVERED order) or standalone. */
  async function seed(label: string, withOrder: boolean) {
    seq += 1;
    const slug = assertTestTenant(`qa-if2b-${RUN}-${seq}-${label}`, "invoice-revisions.db.spec.ts");
    const tenantId = (await prisma.tenant.create({ data: { slug, name: `ACME ${slug}` } })).id;
    tenantIds.push(tenantId);
    const user = (role: string, name: string) =>
      prisma.user.create({
        data: {
          email: `${name}-${slug}@example.invalid`,
          username: `${name}-${slug}`,
          role,
          tenantId,
        } as any,
      });
    const admin = await user("TENANT_ADMIN", "admin");
    const buyer = await user("CUSTOMER", "buyer");
    const customerId = (
      await prisma.customer.create({
        data: { userId: buyer.id, businessName: "Acme Deli", contactName: "Sample", tenantId },
      })
    ).id;
    const productId = (
      await prisma.product.create({
        data: { tenantId, name: "Acme widget", unit: "each", pricePerUnit: 10 },
      })
    ).id;
    let orderId: string | null = null;
    let orderItemId: string | null = null;
    if (withOrder) {
      orderId = (
        await prisma.order.create({
          data: { tenantId, customerId, status: "DELIVERED", subtotal: 100, tax: 0, total: 100 },
        })
      ).id;
      orderItemId = (
        await prisma.orderItem.create({
          data: {
            tenantId,
            orderId,
            productId,
            qty: 10,
            unitPrice: 10,
            subtotal: 100,
            invoicedQty: 10,
          },
        })
      ).id;
    }
    const inv = await prisma.invoice.create({
      data: {
        tenantId,
        customerId,
        orderId,
        invoiceNumber: `INV-IF2B-${RUN}-${seq}`,
        status: "SENT",
        subtotal: 100,
        total: 100,
        dueDate: DUE,
        paymentTermsLabel: "Net 30",
        referenceNumber: "PO-ACME-1",
      },
    });
    const item = await prisma.invoiceItem.create({
      data: {
        tenantId,
        invoiceId: inv.id,
        orderItemId,
        productId,
        description: "Acme widget",
        qty: 10,
        unitPrice: 10,
        subtotal: 100,
      },
    });
    const actor = (over: object = {}) =>
      ({ sub: admin.id, role: "TENANT_ADMIN", tenantId, ...over }) as any;
    return { tenantId, adminId: admin.id, invoiceId: inv.id, orderId, orderItemId, item, actor };
  }
  type S = Awaited<ReturnType<typeof seed>>;

  const as = <T>(s: S, fn: () => Promise<T>) => tenantCtx.run(s.tenantId, fn);
  const revisedRows = (s: S) =>
    prisma.auditLog.findMany({
      where: { entityId: s.invoiceId, action: "invoice.revised" },
      orderBy: { createdAt: "asc" },
    });
  /** The edit screen's save: the one line at `qty`, plus any header fields. */
  const save = async (
    s: S,
    qty: number,
    header: Record<string, unknown> = {},
    actor = s.actor(),
    lineOver: Record<string, unknown> = {},
  ) => {
    const token = (await prisma.invoice.findUnique({ where: { id: s.invoiceId } }))!.updatedAt;
    // The edit screen sends every line as stored (the gate spec's `screen` payload), with this qty.
    const line = {
      id: s.item.id,
      productId: s.item.productId,
      description: "Acme widget",
      qty,
      boxes: null,
      pieces: null,
      unitPrice: 10,
      discount: 0,
      taxRate: 0,
      promoFreeUnits: 0,
      ...lineOver,
    };
    return as(s, () =>
      invoices.update(
        s.invoiceId,
        {
          expectedUpdatedAt: token.toISOString(),
          items: [line],
          discount: 0,
          shippingFee: 0,
          ...header,
        } as never,
        actor,
      ),
    );
  };
  const line = (qty: number) => ({
    productId: expect.any(String),
    qty,
    unitPrice: 10,
    subtotal: qty * 10,
  });

  it("order edit restates a SENT invoice 100.00 to 120.00: the row carries full before and after values", async () => {
    const s = await seed("order", true);
    await prisma.orderItem.update({
      where: { id: s.orderItemId! },
      data: { qty: 12, subtotal: 120, invoicedQty: 12 },
    });
    await prisma.order.update({ where: { id: s.orderId! }, data: { subtotal: 120, total: 120 } });
    await as(s, () =>
      invoices.resyncOrderInvoicesForEdit(s.orderId!, 0, undefined, undefined, s.adminId),
    );

    const rows = await revisedRows(s);
    expect(rows).toHaveLength(1);
    const header = {
      dueDate: DUE.toISOString(),
      paymentTermsLabel: "Net 30",
      referenceNumber: "PO-ACME-1",
    };
    const money = { discount: 0, shippingFee: 0, taxAmount: 0, paid: 0 };
    expect(rows[0].meta).toMatchObject({
      source: "order-edit",
      orderId: s.orderId,
      fromStatus: "SENT",
      toStatus: "SENT",
      totalBefore: 100,
      totalAfter: 120,
      before: { lines: [line(10)], total: 100, ...money, ...header },
      after: { lines: [line(12)], total: 120, ...money, ...header },
    });
  }, 120_000);

  it("invoice edit changes payment terms and reference: both values before and after, never a flag", async () => {
    const s = await seed("header", false);
    await save(s, 10, { paymentTermsLabel: "Net 15", referenceNumber: "PO-ACME-2" });
    const [row] = await revisedRows(s);
    expect(row.meta).toMatchObject({
      source: "invoice-edit",
      // paid: the confirmed payments on both sides (none here), not null
      before: { paymentTermsLabel: "Net 30", referenceNumber: "PO-ACME-1", paid: 0 },
      after: { paymentTermsLabel: "Net 15", referenceNumber: "PO-ACME-2", paid: 0 },
    });
  }, 120_000);

  it("two money edits and one notes edit: 3 entries oldest first, numbered 1-3; revisionCount is 2", async () => {
    const s = await seed("list", false);
    await save(s, 12);
    await save(s, 12, { notes: "back door" });
    await save(s, 15);

    const list = await as(s, () => invoices.revisions(s.invoiceId));
    expect(list.map((e) => [e.number, e.source, e.moneyEdit, e.totalBefore, e.totalAfter])).toEqual(
      [
        [1, "invoice-edit", true, 100, 120],
        [2, "invoice-edit", false, 120, 120],
        [3, "invoice-edit", true, 120, 150],
      ],
    );
    for (const e of list) {
      expect(e).toMatchObject({ byUserId: s.adminId, impersonatedBy: null, reason: null });
      expect(e).toMatchObject({ fromStatus: "SENT", toStatus: "SENT" });
      expect(Date.parse(e.at)).not.toBeNaN();
    }
    expect(list[1].before!.notes).toBeNull();
    expect(list[1].after!.notes).toBe("back door");
    expect(list[2].after!.lines).toEqual([expect.objectContaining({ qty: 15, subtotal: 150 })]);

    const detail: any = await as(s, () => invoices.findOne(s.invoiceId, s.actor()));
    expect(detail.revisionCount).toBe(2);
  }, 120_000);

  it("a description-only save: the entry shows the line's description before and after, and is not a money edit", async () => {
    const s = await seed("words", false);
    await save(s, 10, {}, s.actor(), { description: "Acme widget, blue" });
    const [entry] = await as(s, () => invoices.revisions(s.invoiceId));
    expect(entry).toMatchObject({ moneyEdit: false, totalBefore: 100, totalAfter: 100 });
    expect(entry.before!.lines).toEqual([
      expect.objectContaining({
        description: "Acme widget",
        notes: null,
        discount: 0,
        subtotal: 100,
      }),
    ]);
    expect(entry.after!.lines).toEqual([
      expect.objectContaining({
        description: "Acme widget, blue",
        notes: null,
        discount: 0,
        subtotal: 100,
      }),
    ]);
  }, 120_000);

  it("an edit made under a support session names the support user as well", async () => {
    const s = await seed("support", false);
    await save(s, 11, {}, s.actor({ impersonatedBy: "support-user-1" }));
    const [entry] = await as(s, () => invoices.revisions(s.invoiceId));
    expect(entry).toMatchObject({ byUserId: s.adminId, impersonatedBy: "support-user-1" });
  }, 120_000);

  it("an order edit made under a support session names the support user as well", async () => {
    const s = await seed("support-order", true);
    await prisma.orderItem.update({
      where: { id: s.orderItemId! },
      data: { qty: 12, subtotal: 120, invoicedQty: 12 },
    });
    await prisma.order.update({ where: { id: s.orderId! }, data: { subtotal: 120, total: 120 } });
    await as(s, () =>
      runWithImpersonation("support-user-2", () =>
        invoices.resyncOrderInvoicesForEdit(s.orderId!, 0, undefined, undefined, s.adminId),
      ),
    );

    const [entry] = await as(s, () => invoices.revisions(s.invoiceId));
    expect(entry).toMatchObject({
      source: "order-edit",
      byUserId: s.adminId,
      impersonatedBy: "support-user-2",
    });
  }, 120_000);

  it("tenant B asks for tenant A's revisions: 404, nothing listed", async () => {
    const a = await seed("tenant-a", false);
    await save(a, 11);
    const b = await seed("tenant-b", false);
    await expect(as(b, () => invoices.revisions(a.invoiceId))).rejects.toMatchObject({
      status: 404,
    });
  }, 120_000);

  describe("W-3914: a version keeps the customer's name and the addresses of its day", () => {
    const OFFICE = {
      line1: "5 Office Ave",
      line2: null,
      city: "Austin",
      state: "TX",
      zip: "78702",
    };
    const DOCK = { line1: "9 Dock Rd", line2: "Gate 2", city: "Waco", state: "TX", zip: "76701" };
    const HOME = { line1: "1 Main St", line2: null, city: "Austin", state: "TX", zip: "78701" };
    const LATER = { line1: "77 New Rd", line2: null, city: "Dallas", state: "TX", zip: "75201" };
    const customerOf = async (s: S) =>
      (await prisma.invoice.findUniqueOrThrow({ where: { id: s.invoiceId } })).customerId;
    const setDefault = async (s: S, address: typeof HOME) => {
      const customerId = await customerOf(s);
      await prisma.customerAddress.deleteMany({ where: { customerId } });
      await prisma.customerAddress.create({
        data: { ...address, tenantId: s.tenantId, customerId, isDefault: true },
      });
    };
    const rename = async (s: S, businessName: string) =>
      prisma.customer.update({ where: { id: await customerOf(s) }, data: { businessName } });
    const billedTo = async (s: S) =>
      (await as(s, () => invoices.revisions(s.invoiceId))).map((e) => e.billedTo);

    it("issued edit, its own two addresses, both changed later: each version shows its own day's", async () => {
      const s = await seed("addr-own", false);
      await prisma.invoice.update({
        where: { id: s.invoiceId },
        data: { billTo: OFFICE, shipTo: DOCK },
      });
      await save(s, 12);
      await as(s, () =>
        saveInvoiceAddresses(
          prisma,
          s.invoiceId,
          { billTo: LATER, shipTo: null } as never,
          s.actor(),
        ),
      );
      const first = { name: "Acme Deli", billTo: OFFICE, shipTo: DOCK };
      expect(await billedTo(s)).toEqual([first]); // an address save alone writes no version
      await save(s, 13);
      expect(await billedTo(s)).toEqual([
        first,
        { name: "Acme Deli", billTo: expect.objectContaining(LATER), shipTo: null },
      ]);
    }, 120_000);

    it("order edit, the customer's default address, then a new address and name: the version keeps the old ones", async () => {
      const s = await seed("addr-default", true);
      await setDefault(s, HOME);
      await prisma.orderItem.update({
        where: { id: s.orderItemId! },
        data: { qty: 12, subtotal: 120, invoicedQty: 12 },
      });
      await prisma.order.update({ where: { id: s.orderId! }, data: { subtotal: 120, total: 120 } });
      await as(s, () =>
        invoices.resyncOrderInvoicesForEdit(s.orderId!, 0, undefined, undefined, s.adminId),
      );
      await setDefault(s, LATER);
      await rename(s, "Acme Market");
      expect(await billedTo(s)).toEqual([{ name: "Acme Deli", billTo: HOME, shipTo: null }]);
    }, 120_000);

    it("terms edit, a customer without any address: the save works and the version says none", async () => {
      const s = await seed("addr-none", false);
      await save(s, 10, { paymentTermsLabel: "Net 15" });
      expect(await billedTo(s)).toEqual([{ name: "Acme Deli", billTo: null, shipTo: null }]);
    }, 120_000);

    it("another business's invoice: nothing of its customer is read", async () => {
      const a = await seed("addr-a", false);
      await setDefault(a, HOME);
      const b = await seed("addr-b", false);
      const view = { id: a.invoiceId, status: "SENT", lines: [], total: 1 } as any;
      await as(b, () =>
        prisma.tenantTransaction((tx) =>
          auditRestatement(tx, {
            orderId: null,
            actor: null,
            before: view,
            after: view,
            linesChanged: 0,
            paid: 0,
          }),
        ),
      );
      const [row] = await revisedRows(a);
      expect(row.tenantId).toBe(b.tenantId);
      expect((row.meta as any).billedTo).toEqual({ name: null, billTo: null, shipTo: null });
    }, 120_000);
  });
});
