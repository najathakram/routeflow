/**
 * W-1901 — the buyer portal hides a VOID invoice that was voided while still a DRAFT (never issued).
 *
 * Owner 2026-12-10: "Hide it from the customer". Hidden only when ALL hold: VOID, sentAt null, viewedAt null and an
 * `invoice.voided` audit row whose before.status is DRAFT. An imported / opening invoice that was voided (non-draft
 * before), a legacy void with no audit row, and a sent-then-voided invoice all stay visible as VOID.
 *
 * The db is an in-memory fake that honours exactly the where shapes the helper sends. Placeholder data only.
 */
import { oversellReaderOffProvider } from "../orders/testing/policy-reader-provider";
import { InjectionToken, NotFoundException } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { BuyerController } from "./buyer.controller";
import { BuyerService } from "./buyer.service";
import { BuyerCatalogService } from "./buyer-catalog.service";
import { BuyerDashboardService } from "./buyer-dashboard.service";
import { ReplenishmentService } from "./replenishment.service";
import { ShelfService } from "./shelf.service";
import { StatementService } from "./statement.service";
import { StatementPdfService } from "./statement-pdf.service";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { PromotionsService } from "../promotions/promotions.service";
import { FeatureConfigService } from "../billing/feature-config.service";
import { OrdersService } from "../orders/orders.service";
import { ChangeRequestsService } from "../orders/change-requests.service";
import { InvoicesService } from "../invoices/invoices.service";
import { InvoicePdfService } from "../invoices/invoice-pdf.service";
import { CustomersService } from "../customers/customers.service";
import { OrderTemplatesService } from "../order-templates/order-templates.service";
import { AuthorizationsService } from "../authorizations/authorizations.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";

const CTX = {
  customerId: "c-mine",
  tenantId: "t-1",
  tenantSlug: "acme",
  userId: null,
  customer: { id: "c-mine", businessName: "Sample Buyer Co" },
};

type Row = {
  id: string;
  customerId: string;
  status: string;
  sentAt: Date | null;
  viewedAt: Date | null;
  pdfUrl: string | null;
  items: never[];
};
const row = (id: string, status: string, over: Partial<Row> = {}): Row => ({
  id,
  customerId: "c-mine",
  status,
  sentAt: null,
  viewedAt: null,
  pdfUrl: null,
  items: [],
  ...over,
});
const voidedFrom = (invoiceId: string, before: string, at = 1) => ({
  entityId: invoiceId,
  createdAt: new Date(at),
  meta: { v: 1, before: { status: before }, after: { status: "VOID" } },
});

// The five cases of the ruling, plus a foreign tenant's lookalike.
const ROWS: Row[] = [
  row("draft-voided", "VOID"),
  row("imported-voided", "VOID"),
  row("legacy-voided", "VOID"),
  row("sent-voided", "VOID", { sentAt: new Date(5) }),
  row("plain-draft", "DRAFT"),
  row("sent-live", "SENT", { sentAt: new Date(5) }),
];
const AUDIT = [
  voidedFrom("draft-voided", "DRAFT"),
  voidedFrom("imported-voided", "SENT"),
  voidedFrom("sent-voided", "SENT"),
];

async function boot() {
  const rows = ROWS.map((r) => ({ ...r }));
  const matches = (r: Row, where: any) =>
    (where.id === undefined || r.id === where.id) &&
    (where.customerId === undefined || r.customerId === where.customerId) &&
    (where.status === undefined || r.status === where.status) &&
    (where.sentAt === undefined || r.sentAt === where.sentAt) &&
    (where.viewedAt === undefined || r.viewedAt === where.viewedAt);
  const update = jest.fn().mockResolvedValue({});
  const db = {
    invoice: {
      update,
      findMany: jest.fn(async ({ where }: any) => rows.filter((r) => matches(r, where))),
    },
    auditLog: {
      findMany: jest.fn(async ({ where }: any) => {
        expect(where.action).toBe("invoice.voided");
        return AUDIT.filter((a) => where.entityId.in.includes(a.entityId));
      }),
    },
  };
  // findAll honours the buyer boundary's own exclusion (third arg), like the real listInvoices.
  const findAll = jest.fn(async (q: any, _u: any, opts?: { excludeIds?: string[] }) => {
    const data = rows.filter(
      (r) =>
        r.customerId === q.customerId &&
        q.statuses.includes(r.status) &&
        !(opts?.excludeIds ?? []).includes(r.id),
    );
    return { data, meta: { total: data.length, page: 1, limit: 20, totalPages: 1 } };
  });
  const findOne = jest.fn(async (id: string) => ({ ...rows.find((r) => r.id === id)! }));
  const stub = (token: InjectionToken) => ({ provide: token, useValue: {} });
  const moduleRef = await Test.createTestingModule({
    controllers: [BuyerController],
    providers: [
      oversellReaderOffProvider,
      { provide: InvoicesService, useValue: { findOne, findAll } },
      { provide: InvoicePdfService, useValue: { getOrGenerate: jest.fn() } },
      // getTenantId: the detail reads the zone (W-3064); none here = UTC
      { provide: PrismaService, useValue: { forTenant: () => db, getTenantId: () => null } },
      { provide: FeatureConfigService, useValue: { getEffectiveMode: async () => "on" } },
      ...[
        BuyerService,
        BuyerCatalogService,
        BuyerDashboardService,
        ReplenishmentService,
        ShelfService,
        StockAlertService,
        PromotionsService,
        OrdersService,
        ChangeRequestsService,
        StatementService,
        StatementPdfService,
        CustomersService,
        OrderTemplatesService,
        AuthorizationsService,
        SystemConfigService,
        TenantContextService,
      ].map(stub),
    ],
  }).compile();
  return { controller: moduleRef.get(BuyerController), update, db };
}

describe("GET /buyer/invoices — a draft voided before it was ever issued is hidden (W-1901)", () => {
  it("lists the sent-then-voided, imported-voided and legacy-voided invoices; hides the DRAFT-then-voided one and a plain DRAFT", async () => {
    const { controller } = await boot();
    const res: any = await controller.getInvoices(CTX, {});
    const ids = res.data.map((i: any) => i.id).sort();
    expect(ids).toEqual(["imported-voided", "legacy-voided", "sent-live", "sent-voided"]);
  });
});

describe("GET /buyer/invoices/:id — the same predicate on the detail (W-1901)", () => {
  it("DRAFT-then-voided answers 404 and writes nothing", async () => {
    const { controller, update } = await boot();
    await expect(controller.getInvoice("draft-voided", CTX)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(update).not.toHaveBeenCalled();
  });

  it.each(["imported-voided", "legacy-voided", "sent-voided"])(
    "%s still opens as VOID",
    async (id) => {
      const { controller } = await boot();
      const res: any = await controller.getInvoice(id, CTX);
      expect(res).toEqual(expect.objectContaining({ id, status: "VOID" }));
    },
  );

  it("a plain DRAFT still answers 404", async () => {
    const { controller } = await boot();
    await expect(controller.getInvoice("plain-draft", CTX)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});
