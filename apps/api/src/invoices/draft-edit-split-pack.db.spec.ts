/**
 * Invoice-parity audit A-10: DB-lane pins on the pack (`unitsPerBox`) a DRAFT `update()` stores
 * on a line that carries a box/piece split. The audit read it as "a draft edit can store a boxed
 * line with no pack"; measured against a real Postgres, every write that carries a split stores
 * the pack, so A-10 closed on these pins and the write path is unchanged. The one shape that does
 * store no pack, a boxed product sold with NO split, is B1547 (create() does the same); the levy
 * basis of a product swap with no split is B1548. Returns never read the live pack (B1531b).
 *
 * Collected only by `jest.db.config.js` (`.db.spec.ts$`). Every tenant is a throwaway
 * `qa-a10-<run>-<n>-<label>` slug approved by `assertTestTenant`; `afterAll` deletes exactly the
 * tenants this run created, in FK order.
 */

// Prevent Jest from traversing ESM-only dependencies (same guard as invoices.update-in-place.db.spec.ts).
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({
  compressDocument: jest.fn(),
}));

import { Test, TestingModule } from "@nestjs/testing";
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
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { EstimatesService } from "../estimates/estimates.service";
import { NumberingService } from "../import/numbering.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN_SUFFIX = randomUUID().slice(0, 8);
let tenantSeq = 0;

describeDb("a DRAFT edit stores the pack of every line it splits (A-10), real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let invoicesService: InvoicesService;
  const createdTenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InvoicesService,
        {
          provide: SellingRestrictionsService,
          useValue: { assertLinesSellable: jest.fn().mockResolvedValue(undefined) },
        },
        EstimatesService,
        NumberingService,
        { provide: PrismaService, useValue: prisma },
        { provide: RouteFlowGateway, useValue: { emitInvoiceUpdated: jest.fn() } },
        { provide: EmailService, useValue: { isEmailConfigured: jest.fn() } },
        { provide: InvoicePdfService, useValue: { getOrGenerate: jest.fn() } },
        {
          provide: SystemConfigService,
          useValue: { get: jest.fn().mockResolvedValue(null), getAll: jest.fn() },
        },
        RegulatedLedgerService,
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
            autoApplyOldestCreditsInTx: jest.fn().mockResolvedValue({ applied: 0 }),
            releaseInvoiceCreditsInTx: jest.fn().mockResolvedValue([]),
          },
        },
        { provide: MessagingService, useValue: { notifyEvent: jest.fn() } },
        { provide: StorageService, useValue: { delete: jest.fn() } },
        {
          provide: EntitlementAuthority,
          useValue: { can: jest.fn().mockResolvedValue(false) },
        },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
        {
          provide: CommissionEngineService,
          useValue: { syncInvoiceCommissionSafe: jest.fn().mockResolvedValue(undefined) },
        },
      ],
    }).compile();
    invoicesService = module.get(InvoicesService);
  });

  afterAll(async () => {
    for (const tenantId of createdTenantIds) {
      const where = { tenantId };
      // eslint-disable-next-line no-await-in-loop
      await Promise.resolve()
        .then(() => prisma.regulatedSalesLedger.deleteMany({ where }))
        .then(() => prisma.auditLog.deleteMany({ where }))
        .then(() => prisma.invoiceItem.deleteMany({ where }))
        .then(() => prisma.invoice.deleteMany({ where }))
        .then(() => prisma.customer.deleteMany({ where }))
        .then(() => prisma.product.deleteMany({ where }))
        .then(() => prisma.user.deleteMany({ where }))
        .then(() => prisma.tenant.delete({ where: { id: tenantId } }))
        .catch((e) => console.warn(`draft-edit-split-pack.db.spec: cleanup failed: ${e}`));
    }
    await prisma?.$disconnect();
  });

  /** A DRAFT with a pack-12 boxed line (2 boxes + 3 = 27 at 30.00 a box) and a plain line. */
  async function seed(label: string) {
    tenantSeq += 1;
    const slug = assertTestTenant(
      `qa-a10-${RUN_SUFFIX}-${tenantSeq}-${label}`,
      "draft-edit-split-pack.db.spec.ts",
    );
    const t = await prisma.tenant.create({ data: { slug, name: `A10 ${slug}` } });
    createdTenantIds.push(t.id);
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId: t.id },
    });
    const customer = await prisma.customer.create({
      data: { userId: user.id, businessName: "Acme buyer", contactName: "qa", tenantId: t.id },
    });
    const product = await prisma.product.create({
      data: {
        tenantId: t.id,
        name: `Acme crate ${label}`,
        unit: "each",
        pricePerUnit: 2.5,
        unitsPerBox: 12,
      },
    });
    const inv = await prisma.invoice.create({
      data: {
        tenantId: t.id,
        customerId: customer.id,
        invoiceNumber: `INV-A10-${RUN_SUFFIX}-${tenantSeq}`,
        status: "DRAFT",
        subtotal: 103.52,
        total: 103.52,
      },
    });
    const boxed = await prisma.invoiceItem.create({
      data: {
        tenantId: t.id,
        invoiceId: inv.id,
        productId: product.id,
        description: "boxed",
        qty: 27,
        boxes: 2,
        pieces: 3,
        unitsPerBox: 12,
        unitPrice: 30,
        subtotal: 67.5,
      },
    });
    const plain = await prisma.invoiceItem.create({
      data: {
        tenantId: t.id,
        invoiceId: inv.id,
        description: "plain",
        qty: 3,
        unitPrice: 12.34,
        discount: 1,
        subtotal: 36.02,
      },
    });
    const lines = (over: { boxed?: object; plain?: object; extra?: object[] } = {}) => [
      {
        id: boxed.id,
        productId: product.id,
        description: "boxed",
        qty: 27,
        boxes: 2,
        pieces: 3,
        unitPrice: 30,
        ...over.boxed,
      },
      { id: plain.id, description: "plain", qty: 3, unitPrice: 12.34, discount: 1, ...over.plain },
      ...(over.extra ?? []).map((x) => ({ productId: product.id, unitPrice: 30, ...x })),
    ];
    const save = (items: unknown[]) =>
      tenantCtx.run(t.id, () => invoicesService.update(inv.id, { items } as any));
    const stored = async (description: string) => {
      const r = await prisma.invoiceItem.findFirstOrThrow({
        where: { invoiceId: inv.id, description },
      });
      const n = (v: unknown) => (v == null ? null : Number(v));
      return {
        qty: n(r.qty),
        boxes: n(r.boxes),
        pieces: n(r.pieces),
        unitsPerBox: n(r.unitsPerBox),
        subtotal: n(r.subtotal),
      };
    };
    /** The product is re-packed after the sale; a stored line's own pack must not follow it. */
    const repackLive = (unitsPerBox: number) =>
      prisma.product.update({ where: { id: product.id }, data: { unitsPerBox } });
    return { t, inv, boxed, plain, product, lines, save, stored, repackLive };
  }

  it("a new line sent as whole boxes stores the pack its split names", async () => {
    const s = await seed("new-boxes");
    await s.save(s.lines({ extra: [{ description: "new", qty: 24, boxes: 2, pieces: 0 }] }));
    expect(await s.stored("new")).toEqual({
      qty: 24,
      boxes: 2,
      pieces: 0,
      unitsPerBox: 12,
      subtotal: 60,
    });
  });

  it("a new line below one box stores the product's pack and prices at it", async () => {
    const s = await seed("new-part");
    await s.save(s.lines({ extra: [{ description: "new", qty: 5, boxes: 0, pieces: 5 }] }));
    expect(await s.stored("new")).toEqual({
      qty: 5,
      boxes: 0,
      pieces: 5,
      unitsPerBox: 12,
      subtotal: 12.5,
    });
  });

  it("a new line sent as pieces only stores the product's pack", async () => {
    const s = await seed("new-pieces");
    await s.save(s.lines({ extra: [{ description: "new", qty: 7, pieces: 7 }] }));
    expect(await s.stored("new")).toMatchObject({ qty: 7, unitsPerBox: 12, subtotal: 17.5 });
  });

  it("an edited boxed line keeps its own pack", async () => {
    const s = await seed("edit-split");
    await s.repackLive(24); // the live pack differs, so a switch to it (SA-180) turns this red
    await s.save(s.lines({ boxed: { qty: 36, boxes: 3, pieces: 0 } }));
    expect(await s.stored("boxed")).toEqual({
      qty: 36,
      boxes: 3,
      pieces: 0,
      unitsPerBox: 12,
      subtotal: 90,
    });
  });

  it("a quantity-only edit re-splits the line at its own pack", async () => {
    const s = await seed("edit-qty");
    await s.repackLive(24);
    await s.save(s.lines({ boxed: { qty: 30, boxes: undefined, pieces: undefined } }));
    expect(await s.stored("boxed")).toEqual({
      qty: 30,
      boxes: 2,
      pieces: 6,
      unitsPerBox: 12,
      subtotal: 75,
    });
  });

  it("a line stored with no pack takes the pack its own split names when edited", async () => {
    const s = await seed("legacy-edit");
    await prisma.invoiceItem.update({ where: { id: s.boxed.id }, data: { unitsPerBox: null } });
    await s.repackLive(24);
    await s.save(s.lines({ boxed: { qty: 36, boxes: 3, pieces: 0 } }));
    expect(await s.stored("boxed")).toMatchObject({ qty: 36, boxes: 3, unitsPerBox: 12 });
  });

  it("a line swapped to a boxed product with a split takes that product's pack", async () => {
    const s = await seed("swap-split");
    await s.save(
      s.lines({
        plain: {
          productId: s.product.id,
          qty: 24,
          boxes: 2,
          pieces: 0,
          unitPrice: 30,
          discount: 0,
        },
      }),
    );
    expect(await s.stored("plain")).toEqual({
      qty: 24,
      boxes: 2,
      pieces: 0,
      unitsPerBox: 12,
      subtotal: 60,
    });
  });

  it("a stored line with no readable pack is kept as it is when the edit leaves it unchanged", async () => {
    const s = await seed("legacy-keep");
    await prisma.invoiceItem.update({
      where: { id: s.boxed.id },
      data: { unitsPerBox: null, qty: 5, boxes: 0, pieces: 5, subtotal: 12.5 },
    });
    await s.save(s.lines({ boxed: { qty: 5, boxes: 0, pieces: 5 } }));
    expect(await s.stored("boxed")).toEqual({
      qty: 5,
      boxes: 0,
      pieces: 5,
      unitsPerBox: null,
      subtotal: 12.5,
    });
  });

  it("a stored line with no readable pack is refused when its quantity changes", async () => {
    const s = await seed("legacy-refuse");
    await prisma.invoiceItem.update({
      where: { id: s.boxed.id },
      data: { unitsPerBox: null, qty: 5, boxes: 0, pieces: 5, subtotal: 12.5 },
    });
    await expect(s.save(s.lines({ boxed: { qty: 6, boxes: 0, pieces: 6 } }))).rejects.toThrow(
      "set the box and piece count",
    );
    expect(await s.stored("boxed")).toMatchObject({ qty: 5, unitsPerBox: null });
  });
});
