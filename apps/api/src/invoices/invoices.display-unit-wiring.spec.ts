/**
 * SA-827 (T2, F-API): the invoice display unit is snapshotted ONCE, at the DRAFT -> issued transition. It is RESOLVED outside
 * the money tx (resolveIssueDisplayUnits, a non-tx client) and WRITTEN inside it (writeIssueDisplayUnits, a savepoint).
 * Call sites: markSent, the inline flip in createInvoiceFromOrderWithTenant, recordDeliveryPaymentInTx (wasDraft); a revert
 * to draft clears. findOne reads the snapshot for an issued invoice (P4) but resolves live for a DRAFT.
 * Harness: invoices.send-settle.spec.ts.
 */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://files.example.test/invoice.pdf"),
  })),
}));
jest.mock("./invoice-display-unit", () => {
  const actual = jest.requireActual("./invoice-display-unit");
  return {
    ...actual,
    resolveLiveDisplayUnits: jest.fn(),
    resolveDraftIssueUnits: jest.fn(),
    itemsWithDisplayUnits: jest.fn(),
    resolveIssueDisplayUnits: jest.fn(),
    writeIssueDisplayUnits: jest.fn().mockResolvedValue(undefined),
    writeIssueBaseLabels: jest.fn().mockResolvedValue(undefined),
    freezeDraftIssueUnits: jest.fn().mockResolvedValue(undefined),
    freezeIssueUnitsFromCatalog: jest.fn().mockResolvedValue(undefined),
    loadStopDisplayUnitCatalog: jest.fn().mockResolvedValue(null),
    loadStopBaseLabels: jest.fn().mockResolvedValue(null),
    loadDraftBaseLabels: jest.fn(),
    clearIssueDisplayUnits: jest.fn().mockResolvedValue(undefined),
  };
});

import { Test, TestingModule } from "@nestjs/testing";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { InvoiceStatus } from "@prisma/client";

import { InvoicesService } from "./invoices.service";
import { InvoicePdfService } from "./invoice-pdf.service";
import { PrismaService } from "../prisma/prisma.service";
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
import { NumberingService } from "../import/numbering.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";

import {
  clearIssueDisplayUnits,
  freezeDraftIssueUnits,
  freezeIssueUnitsFromCatalog,
  itemsWithDisplayUnits,
  loadDraftBaseLabels,
  loadStopBaseLabels,
  loadStopDisplayUnitCatalog,
  resolveDraftIssueUnits,
  resolveIssueDisplayUnits,
  writeIssueBaseLabels,
  writeIssueDisplayUnits,
} from "./invoice-display-unit";
import { AfterCommit } from "../common/after-commit";
import { fillSparseCasBasis } from "./testing/sparse-line-fixtures";

const INVOICE_ID = "inv-acme-1";
const CUSTOMER_ID = "cust-acme-1";
const TENANT_ID = "tenant-acme-1";
const UNITS = new Map([["it-1", { kind: "pieces" as const, label: "Piece" }]]);
const WORDS = new Map([["p-1", "Bag"]]); // SA-1029 A-1: the pre-tx base words

const fixture = (status: InvoiceStatus) => ({
  id: INVOICE_ID,
  orderId: null as string | null,
  customerId: CUSTOMER_ID,
  tenantId: TENANT_ID,
  invoiceNumber: "INV-ACME-1",
  status,
  deliveryBatchId: null as string | null,
  total: 100,
  issueDate: new Date("2026-09-01T00:00:00.000Z"),
  dueDate: new Date("2026-09-15T00:00:00.000Z"),
  paymentTermsLabel: "Net 15",
  depositPercent: null as number | null,
  depositDueDate: null as Date | null,
  customer: {
    id: CUSTOMER_ID,
    businessName: "Acme Wholesale",
    contactName: "Pat",
    email: "b@acme.test",
  },
  items: [
    {
      id: "it-1",
      productId: "p1",
      invoiceUnitLabel: "Piece",
      invoiceUnitFactor: 1 as number | null,
    },
  ],
  payments: [] as unknown[],
});

describe("InvoicesService display-unit wiring (SA-827)", () => {
  let service: InvoicesService;
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    jest.clearAllMocks();
    (resolveIssueDisplayUnits as jest.Mock).mockResolvedValue(UNITS);
    (resolveDraftIssueUnits as jest.Mock).mockResolvedValue(UNITS);
    (loadDraftBaseLabels as jest.Mock).mockResolvedValue(WORDS);
    (loadStopBaseLabels as jest.Mock).mockResolvedValue(WORDS);
    prisma = createMockPrisma();
    const creditNotes = {
      settleOrderCreditsInTx: jest.fn().mockResolvedValue({ applied: 0, unapplied: 0 }),
      autoApplyOldestCreditsInTx: jest
        .fn()
        .mockResolvedValue({ applied: 0, invoiceStatus: InvoiceStatus.SENT }),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InvoicesService,
        {
          provide: SellingRestrictionsService,
          useValue: { assertLinesSellable: jest.fn().mockResolvedValue(undefined) },
        },
        { provide: PrismaService, useValue: prisma },
        { provide: RouteFlowGateway, useValue: { emitInvoiceUpdated: jest.fn() } },
        {
          provide: EmailService,
          useValue: {
            isEmailConfigured: jest.fn().mockResolvedValue(true),
            sendInvoice: jest.fn().mockResolvedValue({ delivered: true }),
          },
        },
        {
          provide: InvoicePdfService,
          useValue: {
            getOrGenerate: jest.fn().mockResolvedValue("https://files.example.test/invoice.pdf"),
          },
        },
        {
          provide: SystemConfigService,
          useValue: {
            get: jest.fn().mockResolvedValue("false"),
            getAll: jest.fn().mockResolvedValue({}),
          },
        },
        {
          provide: RegulatedLedgerService,
          useValue: {
            writeSaleEntries: jest.fn(),
            reverseInvoiceEntries: jest.fn(),
            correctSaleForPriceChange: jest.fn(),
          },
        },
        {
          provide: AuthorizationGuardService,
          useValue: {
            assertAuthorizedOrThrow: jest.fn().mockResolvedValue(undefined),
            checkAuthorized: jest.fn().mockResolvedValue({ blocked: [] }),
          },
        },
        { provide: CreditNotesService, useValue: creditNotes },
        {
          provide: MessagingService,
          useValue: { notifyEvent: jest.fn().mockResolvedValue(undefined) },
        },
        { provide: StorageService, useValue: {} },
        {
          provide: EntitlementAuthority,
          inject: [EntitlementsService],
          useFactory: (e: { hasFlag?: (t: string, k: string) => Promise<boolean> }) => ({
            can: (t: string, k: string) => e.hasFlag?.(t, k) ?? Promise.resolve(false),
          }),
        },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
        {
          provide: CommissionEngineService,
          useValue: { syncInvoiceCommissionSafe: jest.fn().mockResolvedValue(undefined) },
        },
        {
          provide: NumberingService,
          useValue: { reserveNext: jest.fn().mockResolvedValue("INV-2026-0001") },
        },
      ],
    }).compile();

    service = module.get<InvoicesService>(InvoicesService);
  });

  it("markSent on a DRAFT: resolves OUTSIDE the tx via resolveDraftIssueUnits, then writes INSIDE it for this invoice", async () => {
    const draft = fixture(InvoiceStatus.DRAFT);
    prisma.invoice.findUnique.mockResolvedValue(draft);
    prisma.invoice.update.mockResolvedValue({ ...draft, status: InvoiceStatus.SENT });
    await service.send(INVOICE_ID);
    expect(resolveDraftIssueUnits).toHaveBeenCalledTimes(1);
    const [readDb, invoiceId] = (resolveDraftIssueUnits as jest.Mock).mock.calls[0];
    expect(readDb).toBe(prisma.forTenant()); // a non-transaction client
    expect(invoiceId).toBe(INVOICE_ID);
    expect(writeIssueDisplayUnits).toHaveBeenCalledTimes(1);
    const [tx, id, units] = (writeIssueDisplayUnits as jest.Mock).mock.calls[0];
    expect(tx).not.toBe(prisma.forTenant());
    expect(typeof tx.$executeRaw).toBe("function"); // the tx client the mock tenantTransaction built
    expect(id).toBe(INVOICE_ID);
    expect(units).toBe(UNITS);
    // the resolve ran BEFORE the transaction opened
    expect((resolveDraftIssueUnits as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      prisma.tenantTransaction.mock.invocationCallOrder[0],
    );
  });

  it("markSent: a locked SENT row hands null units to the writer even when units were resolved (a re-send never rewrites)", async () => {
    const sent = fixture(InvoiceStatus.SENT);
    prisma.invoice.findUnique.mockResolvedValue(sent);
    prisma.invoice.update.mockResolvedValue(sent);
    await service.send(INVOICE_ID);
    expect(resolveDraftIssueUnits).toHaveBeenCalledTimes(1);
    expect(writeIssueDisplayUnits).toHaveBeenCalledTimes(1);
    expect((writeIssueDisplayUnits as jest.Mock).mock.calls[0][2]).toBeNull();
  });

  it("markSent: a DRAFT whose resolve returned null writes no unit snapshot, but D-R2 still freezes the base labels", async () => {
    (resolveDraftIssueUnits as jest.Mock).mockResolvedValue(null);
    const draft = fixture(InvoiceStatus.DRAFT);
    prisma.invoice.findUnique.mockResolvedValue(draft);
    prisma.invoice.update.mockResolvedValue({ ...draft, status: InvoiceStatus.SENT });
    await service.send(INVOICE_ID);
    expect((writeIssueDisplayUnits as jest.Mock).mock.calls[0][2]).toBeNull();
    expect(writeIssueBaseLabels).toHaveBeenCalledTimes(1);
    expect((writeIssueBaseLabels as jest.Mock).mock.calls[0][1]).toBe(INVOICE_ID);
    // SA-1029 A-1: the words were read off-tx (the tenant client, before the tx opened) and handed to the writer
    expect((writeIssueBaseLabels as jest.Mock).mock.calls[0][3]).toBe(WORDS);
    const [readDb, , loadedFor] = [
      (loadDraftBaseLabels as jest.Mock).mock.calls[0][0],
      0,
      (loadDraftBaseLabels as jest.Mock).mock.calls[0][2],
    ];
    expect(readDb).toBe(prisma.forTenant());
    expect(loadedFor).toBe(INVOICE_ID);
    expect((loadDraftBaseLabels as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      prisma.tenantTransaction.mock.invocationCallOrder[0],
    );
  });

  it("markSent: a re-send of an issued (SENT) invoice freezes no base labels", async () => {
    const sent = fixture(InvoiceStatus.SENT);
    prisma.invoice.findUnique.mockResolvedValue(sent);
    prisma.invoice.update.mockResolvedValue(sent);
    await service.send(INVOICE_ID);
    expect(writeIssueBaseLabels).not.toHaveBeenCalled();
  });

  describe("recordDeliveryPaymentInTx (wasDraft)", () => {
    const payable = (status: InvoiceStatus) => [
      {
        id: INVOICE_ID,
        total: 100,
        status,
        dueDate: null,
        issueDate: new Date("2026-11-01T00:00:00Z"),
        createdAt: new Date("2026-11-01T00:00:00Z"),
        invoiceNumber: "INV-ACME-1",
        customerId: CUSTOMER_ID,
        tenantId: TENANT_ID,
      },
    ];
    const arm = (status: InvoiceStatus) => {
      prisma.invoice.findMany.mockResolvedValue(payable(status));
      prisma.invoice.findUnique.mockResolvedValue({ status });
      prisma.invoicePayment.findMany.mockResolvedValue([]);
      prisma.paymentCounter.upsert.mockResolvedValue({ next: 2 });
      prisma.invoicePayment.create.mockResolvedValue({ id: "pay-x" });
      prisma.invoice.update.mockResolvedValue({});
    };
    const run = () =>
      (service as any).recordDeliveryPaymentInTx(
        prisma,
        new AfterCommit(),
        ["ord-1"],
        100,
        "CASH",
        null,
        null,
        TEST_RECORDER,
      );

    const CATALOG = { customerId: CUSTOMER_ID } as any;
    const runWith = () =>
      (service as any).recordDeliveryPaymentInTx(
        prisma,
        new AfterCommit(),
        ["ord-1"],
        100,
        "CASH",
        CATALOG,
        WORDS,
        TEST_RECORDER,
      );

    it("a finalized DRAFT freezes from the catalog loaded BEFORE the tx: nothing but the caller's tx is used (no second pooled connection)", async () => {
      arm(InvoiceStatus.DRAFT);
      const forTenant = jest.spyOn(prisma, "forTenant");
      await runWith();
      expect(freezeIssueUnitsFromCatalog).toHaveBeenCalledTimes(1);
      const [tx, inv, catalog] = (freezeIssueUnitsFromCatalog as jest.Mock).mock.calls[0];
      expect(tx).toBe(prisma); // the caller's tx
      expect(inv).toMatchObject({ id: INVOICE_ID, tenantId: TENANT_ID });
      expect(catalog).toBe(CATALOG);
      // SA-1029 A-1: the word is its own call, handed the pre-tx map, after the catalog freeze
      expect(writeIssueBaseLabels).toHaveBeenCalledTimes(1);
      const [wtx, winv, wtenant, words] = (writeIssueBaseLabels as jest.Mock).mock.calls[0];
      expect(wtx).toBe(prisma);
      expect(winv).toBe(INVOICE_ID);
      expect(wtenant).toBe(TENANT_ID);
      expect(words).toBe(WORDS);
      expect((freezeIssueUnitsFromCatalog as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
        (writeIssueBaseLabels as jest.Mock).mock.invocationCallOrder[0],
      );
      expect(freezeDraftIssueUnits).not.toHaveBeenCalled(); // the old call took a readDb off the pool, inside the tx
      expect(forTenant).not.toHaveBeenCalled();
    });

    it("loadUnitCatalog (the pre-tx half the route calls) reads through the tenant client with the service's entitlements", async () => {
      (loadStopDisplayUnitCatalog as jest.Mock).mockClear();
      const stop = { customerId: CUSTOMER_ID, orders: [{ id: "ord-1" }, { id: "ord-2" }] };
      await service.loadUnitCatalog(stop);
      const [db, passedStop, entitlements] = (loadStopDisplayUnitCatalog as jest.Mock).mock
        .calls[0];
      expect(db).toBe(prisma); // forTenant() / getTenantId() are read inside, before any tx
      expect(passedStop).toBe(stop);
      expect(entitlements).toBe((service as any).entitlements);
    });

    it("loadBaseLabels (the other pre-tx half the route calls) reads through the tenant client", async () => {
      (loadStopBaseLabels as jest.Mock).mockClear();
      const stop = { orders: [{ id: "ord-1" }] };
      await service.loadBaseLabels(stop);
      const [db, passedStop] = (loadStopBaseLabels as jest.Mock).mock.calls[0];
      expect(db).toBe(prisma);
      expect(passedStop).toBe(stop);
    });

    it("a null catalog (flag off, a failed load, a multi-customer stop) is handed on as null: the line reads legacy and the payment still lands", async () => {
      arm(InvoiceStatus.DRAFT);
      await (service as any).recordDeliveryPaymentInTx(
        prisma,
        new AfterCommit(),
        ["ord-1"],
        100,
        "CASH",
        null,
        null,
        TEST_RECORDER,
      );
      expect(freezeIssueUnitsFromCatalog).toHaveBeenCalledWith(prisma, expect.anything(), null);
      expect((writeIssueBaseLabels as jest.Mock).mock.calls[0][3]).toBeNull(); // nothing freezes; the payment still lands
      expect(prisma.invoicePayment.create).toHaveBeenCalled();
    });

    it("SA-967 red row: a pool that counts calls sees NONE while the delivery tx is open (7 at 6ef25abeb: 1 flag read + 6 catalog queries), and the labels equal resolveLiveDisplayUnits", async () => {
      const actual = jest.requireActual("./invoice-display-unit");
      for (const name of [
        "freezeIssueUnitsFromCatalog",
        "freezeDraftIssueUnits",
        "loadStopDisplayUnitCatalog",
      ])
        (
          ({
            freezeIssueUnitsFromCatalog,
            freezeDraftIssueUnits,
            loadStopDisplayUnitCatalog,
          }) as any
        )[name].mockImplementation(actual[name]);
      const poolCalls = { n: 0 };
      const counted = (v: unknown) =>
        jest.fn(async () => {
          poolCalls.n += 1;
          return v;
        });
      const productRow = {
        id: "p1",
        unit: "Box",
        packLabel: "Box",
        baseUnitLabel: "Piece",
        unitsPerBox: 15,
        pricePerUnit: "30.01",
        priceTier2: null,
        priceTier3: null,
        priceTier4: null,
        priceTier5: null,
        orderUnitRef: null,
        packAuto: null,
        invoiceUnitRef: null,
      };
      const pool = {
        customer: { findFirst: counted({ pricingTier: 1 }) },
        customerPrice: { findMany: counted([]) },
        productTierUnit: { findMany: counted([]) },
        product: { findMany: counted([productRow]) },
        productUnit: { findMany: counted([]) },
        systemConfig: { findFirst: counted({ value: "smallest" }) },
        orderItem: { findMany: counted([{ productId: "p1" }]) },
      };
      const entitlements = { hasFlagStrict: counted(true) };
      (prisma.forTenant as jest.Mock).mockReturnValue(pool);
      (prisma.getTenantId as jest.Mock).mockReturnValue(TENANT_ID);
      (service as any).entitlements = entitlements;
      prisma.invoice.findFirst.mockResolvedValue({ customerId: CUSTOMER_ID });
      prisma.invoiceItem.findMany.mockResolvedValue([{ id: "it-1", productId: "p1" }]);
      prisma.invoiceItem.updateMany.mockResolvedValue({ count: 1 });
      prisma.$executeRaw.mockResolvedValue(0);
      arm(InvoiceStatus.DRAFT);

      // the pre-tx half the route runs (it does not exist at 6ef25abeb, where the freeze reads the pool inside the tx)
      const stop = { customerId: CUSTOMER_ID, orders: [{ id: "ord-1" }] };
      const catalog = (await (service as any).loadUnitCatalog?.(stop)) ?? null;
      const before = poolCalls.n;
      await (service as any).recordDeliveryPaymentInTx(
        prisma,
        new AfterCommit(),
        ["ord-1"],
        100,
        "CASH",
        catalog,
        undefined,
        TEST_RECORDER,
      );
      expect(poolCalls.n - before).toBe(0); // observed: 7 at 6ef25abeb

      const frozen = prisma.invoiceItem.updateMany.mock.calls[0][0].data.invoiceUnitLabel;
      const live = await actual.resolveLiveDisplayUnits(
        pool,
        TENANT_ID,
        { customerId: CUSTOMER_ID, items: [{ id: "it-1", productId: "p1" }] },
        entitlements,
      );
      expect(frozen).toBe(live.get("it-1").label);
      expect(frozen).toBe("Piece");
    });

    it("an already issued invoice makes no freeze call", async () => {
      arm(InvoiceStatus.SENT);
      await runWith();
      expect(freezeDraftIssueUnits).not.toHaveBeenCalled();
      expect(freezeIssueUnitsFromCatalog).not.toHaveBeenCalled();
    });
  });

  describe("revertInvoiceToDraft", () => {
    it("clears the snapshot inside the revert tx, so a re-issue snapshots afresh", async () => {
      const sent = fixture(InvoiceStatus.SENT);
      prisma.invoice.findUnique.mockResolvedValue({ ...sent, payments: [] });
      prisma.invoicePayment.count.mockResolvedValue(0);
      prisma.invoice.update.mockResolvedValue({ ...sent, status: InvoiceStatus.DRAFT });
      await service.revertInvoiceToDraft(INVOICE_ID);
      expect(clearIssueDisplayUnits).toHaveBeenCalledTimes(1);
      const [tx, id] = (clearIssueDisplayUnits as jest.Mock).mock.calls[0];
      expect(typeof tx.$executeRaw).toBe("function");
      expect(id).toBe(INVOICE_ID);
    });

    // SA-1508 (R-197-D F2): the decision is re-taken on the LOCKED row, after the lock statement.
    it("refuses on what the locked re-read sees (a payment since the pre-read)", async () => {
      prisma.invoice.findUnique.mockResolvedValue({
        id: INVOICE_ID,
        status: InvoiceStatus.SENT,
        payments: [{ status: "PAID" }], // landed after the pre-read count of 0
      });
      prisma.invoicePayment.count.mockResolvedValue(0);

      await expect(service.revertInvoiceToDraft(INVOICE_ID)).rejects.toThrow("payments recorded");
      expect(prisma.invoice.update).not.toHaveBeenCalled();
    });

    it("refuses a status that changed to VOID since the pre-read, and writes nothing", async () => {
      prisma.invoice.findUnique
        .mockResolvedValueOnce({ id: INVOICE_ID, status: InvoiceStatus.SENT }) // the pre-read
        .mockResolvedValueOnce({ id: INVOICE_ID, status: InvoiceStatus.VOID, payments: [] }); // under the lock
      prisma.invoicePayment.count.mockResolvedValue(0);

      await expect(service.revertInvoiceToDraft(INVOICE_ID)).rejects.toThrow(
        "Current status: VOID",
      );
      expect(prisma.invoice.update).not.toHaveBeenCalled();
    });

    it("writes with a status predicate", async () => {
      prisma.invoice.findUnique.mockResolvedValue({
        id: INVOICE_ID,
        tenantId: TENANT_ID, // W-1504 PR-2: the invoice.reverted-to-draft row names its tenant
        total: 100,
        status: InvoiceStatus.OVERDUE,
        payments: [],
      });
      prisma.invoicePayment.count.mockResolvedValue(0);
      prisma.invoice.update.mockResolvedValue({ id: INVOICE_ID, status: "DRAFT" });

      await service.revertInvoiceToDraft(INVOICE_ID);

      expect(prisma.invoice.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: INVOICE_ID, status: { in: ["SENT", "VIEWED", "OVERDUE"] } },
        }),
      );
    });
  });

  describe("createInvoiceFromOrderWithTenant inline DRAFT -> SENT flip", () => {
    it("resolves and writes with the same client (no tx), for the new invoice and the order's tenant", async () => {
      fillSparseCasBasis(); // #2645: the hand-built order line names only what this test needs
      prisma.orderItem.updateMany.mockResolvedValue({ count: 1 } as any); // #2070: the invoicedQty CAS matches
      jest
        .spyOn(service as any, "resolveTenantInvoiceDefaults")
        .mockResolvedValue({ notes: null, terms: null, timezone: null });
      jest.spyOn(service as any, "generateInvoiceNumber").mockResolvedValue("INV-ISSUE");
      prisma.customer.findFirst.mockResolvedValue({
        isTaxExempt: false,
        defaultPaymentTerms: null,
        defaultDepositPercent: null,
      });
      prisma.tenantConfig.findUnique.mockResolvedValue(null);
      const cfg: Record<string, string> = {
        "invoice.depositDefaultPercent": "30",
        "invoice.depositCollectAtOrder": "true",
      };
      prisma.systemConfig.findFirst.mockImplementation((args: any) =>
        Promise.resolve(cfg[args?.where?.key] != null ? { value: cfg[args.where.key] } : null),
      );
      prisma.order.findFirst.mockResolvedValue({
        id: "ord-issue",
        customerId: "cust-1",
        orderNumber: "ORD-ISSUE",
        subtotal: 100,
        tax: 0,
        status: "PENDING",
        lineItems: [
          {
            id: "li-1",
            productId: "p1",
            name: null,
            qty: 2,
            invoicedQty: 0,
            unitPrice: 50,
            originalPrice: null,
            priceType: "STANDARD",
            product: { name: "Widget", unitsPerBox: 0 },
          },
        ],
      });
      let row: any;
      prisma.invoice.create.mockImplementation((args: any) => {
        row = { id: "inv-issue-1", ...args.data, items: [], payments: [], customer: {} };
        return Promise.resolve(row);
      });
      prisma.invoice.update.mockImplementation((args: any) => {
        row = { ...row, ...args.data };
        return Promise.resolve(row);
      });

      const out = (await service.createInvoiceFromOrderWithTenant("ord-issue", TENANT_ID)) as any[];

      expect(out[0].status).toBe(InvoiceStatus.SENT);
      expect(freezeDraftIssueUnits).toHaveBeenCalledTimes(1);
      const [readDb, writeDb, inv, entitlements] = (freezeDraftIssueUnits as jest.Mock).mock
        .calls[0];
      expect(readDb).toBe(writeDb); // the same client: no tx, so no savepoint
      expect(writeDb).toBe(prisma);
      expect(inv).toMatchObject({ id: "inv-issue-1", tenantId: TENANT_ID });
      expect(entitlements).toBe((service as any).entitlements);
    });
  });

  const findOneOf = (status: InvoiceStatus) => {
    const inv = { ...fixture(status), dueDate: null, order: null };
    (prisma as any).invoice.findUnique.mockResolvedValue(inv);
    return service.findOne(INVOICE_ID) as unknown as Promise<{
      items: Array<{ displayUnit: { kind: string; label: string | null } }>;
    }>;
  };

  it("findOne hands the invoice's status/tenant/customer to itemsWithDisplayUnits and returns its items (P4 lives in the unit spec)", async () => {
    const resolved = [{ id: "it-1", displayUnit: { kind: "pieces", label: "Piece" } }];
    (itemsWithDisplayUnits as jest.Mock).mockResolvedValue(resolved);
    const out = await findOneOf(InvoiceStatus.SENT);
    expect(itemsWithDisplayUnits).toHaveBeenCalledTimes(1);
    const [readDb, inv] = (itemsWithDisplayUnits as jest.Mock).mock.calls[0];
    expect(readDb).toBe(prisma.forTenant());
    expect(inv).toMatchObject({
      status: InvoiceStatus.SENT,
      tenantId: TENANT_ID,
      customerId: CUSTOMER_ID,
    });
    expect(inv.items.map((i: { id: string }) => i.id)).toEqual(["it-1"]);
    // SA-1058: toEqual, because findOne returns the helper's sorted copy of these lines.
    expect(out.items).toEqual(resolved);
  });

  it("findOne on a DRAFT passes the DRAFT status through (the live preference is resolved inside the helper)", async () => {
    (itemsWithDisplayUnits as jest.Mock).mockResolvedValue([]);
    await findOneOf(InvoiceStatus.DRAFT);
    expect((itemsWithDisplayUnits as jest.Mock).mock.calls[0][1].status).toBe(InvoiceStatus.DRAFT);
  });
});
