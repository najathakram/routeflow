/**
 * Unit tests for InvoicePdfService and the PDF's per-line promo helpers — F03
 * ("payment-status truth and invoice documents"), covering T-B97 (R1: the PDF's
 * payment query must be CONFIRMED-basis) and T-B103 (R9: promo/original-price
 * display). Uses the standard createMockPrisma() helper so no real DB is needed.
 *
 * `@react-pdf/renderer` and `./invoice-pdf-template` are globally stubbed in
 * apps/api/package.json's jest.moduleNameMapper (the real react-pdf/ESM pipeline never
 * runs under Jest). This file's own `jest.mock("@react-pdf/renderer", ...)` below takes
 * precedence over that global stub for renderToBuffer, and additionally RECORDS the
 * `invoice` prop of the React element InvoicePdfService hands it.
 *
 * WHAT THAT CAPTURE CAN AND CANNOT PROVE — the service builds the template's props as
 * `{ ...inv, items, tenant, variant, generatedAt, depositAmount }` (invoice-pdf.service.ts
 * :172-179), so any field this file puts INTO the `findUnique` fixture comes back out of
 * the capture unchanged. Asserting such a field back is asserting the fixture against
 * itself and can never fail. Only two things about the payload are genuinely the
 * service's own work and are therefore what this file asserts on:
 *   1. WHICH payment rows the query returns — the mock reproduces the DB by honouring
 *      the `include.payments.where` the service actually passes (T-B97), and
 *   2. fields the service must ADD that no fixture supplies (the tenant's
 *      hide-original-price setting, T-B103).
 * The renderer half of R9 (the "N free" note and the struck original price) is
 * unreachable through this service — the template module is replaced by
 * apps/api/test/__mocks__/invoice-pdf-template.js — so it is proven directly against
 * the pure helpers in ./invoice-pdf-item at the bottom of this file.
 */

let mockCapturedInvoice: any = null;

jest.mock("@react-pdf/renderer", () => ({
  renderToBuffer: jest.fn(async (element: any) => {
    mockCapturedInvoice = element?.props?.invoice ?? null;
    return Buffer.from("");
  }),
}));

import { readFileSync } from "fs";
import { join } from "path";
import { NotFoundException } from "@nestjs/common";
import { Test, TestingModule } from "@nestjs/testing";
import { baseUnitSuffix } from "@routeflow/pricing";
import { InvoicePdfService, invoicePdfStorageKey } from "./invoice-pdf.service";
import { promoNote, qtyCellText, showOriginalPrice } from "./invoice-pdf-item";
import { pdfTotalsVisibility } from "./invoice-pdf-totals-visibility";
import { buildInvoiceEmailPayload } from "./invoice-email-payload";
import { PrismaService } from "../prisma/prisma.service";
import { StorageService } from "../storage/storage.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { createMockPrisma } from "../testing/prisma-mock";

function makeStorage() {
  return {
    upload: jest.fn().mockResolvedValue(undefined),
    download: jest.fn().mockResolvedValue(Buffer.from("")),
    presignedUrl: jest.fn().mockResolvedValue("https://cdn.example.com/invoice-pdfs/inv-1.pdf"),
  } as any;
}

/**
 * SystemConfig is how this repo stores the tenant's invoice display settings
 * (`invoices.service.ts:2963` reads `systemConfig.get("invoice.hideOriginalPrice")`).
 * InvoicePdfService has never needed it, so the service is built through Nest here
 * rather than with `new`: whichever dependency shape the fix picks — injecting
 * SystemConfigService (the house convention) or reading `prisma.systemConfig` — Nest
 * hands it only the constructor params it declares, so this build keeps working
 * instead of passing `undefined` into a newly added third parameter.
 */
async function makeService(
  prisma: any,
  storage: any,
  hideOriginalPrice: string | null,
  hidePerPiece: string | null = null,
  extraConfig: Record<string, string> = {},
) {
  const systemConfig = {
    get: jest.fn(async (key: string) =>
      key === "invoice.hideOriginalPrice"
        ? hideOriginalPrice
        : key === "invoice.hidePerPiece"
          ? hidePerPiece
          : null,
    ),
    getAll: jest.fn(async () => {
      const all: Record<string, string> = {};
      if (hideOriginalPrice != null) all["invoice.hideOriginalPrice"] = hideOriginalPrice;
      if (hidePerPiece != null) all["invoice.hidePerPiece"] = hidePerPiece;
      return { ...all, ...extraConfig };
    }),
    set: jest.fn().mockResolvedValue(undefined),
  };
  (prisma.systemConfig.findFirst as jest.Mock).mockResolvedValue(
    hideOriginalPrice == null
      ? null
      : { key: "invoice.hideOriginalPrice", value: hideOriginalPrice },
  );
  (prisma.systemConfig.findMany as jest.Mock).mockResolvedValue(
    hideOriginalPrice == null
      ? []
      : [{ key: "invoice.hideOriginalPrice", value: hideOriginalPrice }],
  );

  const module: TestingModule = await Test.createTestingModule({
    providers: [
      InvoicePdfService,
      { provide: PrismaService, useValue: prisma },
      { provide: StorageService, useValue: storage },
      { provide: SystemConfigService, useValue: systemConfig },
    ],
  }).compile();

  return module.get<InvoicePdfService>(InvoicePdfService);
}

const TENANT_CONFIG = {
  businessName: "Acme Distributors",
  addressLine1: null,
  addressLine2: null,
  city: null,
  state: null,
  zip: null,
  country: null,
  phone: null,
  website: null,
  customerEmail: null,
  primaryColor: null,
  logoKey: null,
};

/**
 * BOGO/promo fixture per the T-B103 row: qty 6, 1 free unit, $10/unit, $12
 * original (pre-promo) per-unit price, $50 stored subtotal — 10*(6-1), never
 * the naive 10*6 = 60 a re-derive-from-qty bug would produce.
 */
function baseInvoiceFixture(overrides: Record<string, any> = {}) {
  return {
    id: "inv-1",
    tenantId: "tenant-1",
    invoiceNumber: "INV-3001",
    status: "PARTIAL",
    issueDate: new Date("2026-01-01T00:00:00.000Z"),
    dueDate: new Date("2026-01-31T00:00:00.000Z"),
    subtotal: 50,
    taxAmount: 0,
    discount: 0,
    shippingFee: 0,
    total: 50,
    depositPercent: null,
    depositDueDate: null,
    notes: null,
    terms: null,
    shippingCarrier: null,
    shippingTrackingNumber: null,
    customer: {
      id: "cust-1",
      businessName: "Acme Buyer",
      contactName: null,
      phone: null,
      addresses: [],
    },
    items: [
      {
        id: "item-1",
        description: "Widget (BOGO)",
        qty: 6,
        unitPrice: 10,
        discount: 0,
        taxRate: 0,
        subtotal: 50,
        boxes: null,
        pieces: null,
        unitsPerBox: null,
        originalPrice: 12,
        priceType: "PROMO",
        promoFreeUnits: 1,
        notes: null,
        // barcode/sku/unitSku all null so invoiceItemCode() returns null and the
        // bwip-js barcode branch (untested, unrelated here) never runs.
        product: { id: "p1", name: "Widget", barcode: null, sku: null, unitSku: null },
      },
    ],
    payments: [],
    order: null,
    ...overrides,
  };
}

/** Does a payment row's status satisfy the Prisma `where.status` condition given? */
const matchesStatus = (value: string, cond: any): boolean => {
  if (cond === undefined) return true;
  if (typeof cond === "string") return value === cond;
  if (cond.equals !== undefined) return value === cond.equals;
  if (cond.not !== undefined) return value !== cond.not;
  if (cond.in !== undefined) return (cond.in as string[]).includes(value);
  return true;
};

describe("InvoicePdfService.generateAndUpload — payment truth (T-B97, R1, REG-B11 / REG-B97)", () => {
  beforeEach(() => {
    mockCapturedInvoice = null;
    jest.clearAllMocks();
  });

  it("REG-B11 (PDF leg, B97): a $500 invoice with $300 PAID + $200 DRAFT shows the customer $300 received — never $500", async () => {
    const prisma = createMockPrisma();
    // The two rows as the DB holds them. `findUnique` below reproduces the DB by
    // honouring whatever `include.payments.where` the service passes, so this
    // assertion pins the resulting NUMBER rather than a query shape: a fix that
    // filters in the query and a fix that filters in memory both satisfy it, and
    // today's `{ status: { not: "VOID" } }` (invoice-pdf.service.ts:63) cannot.
    const paymentRows = [
      { id: "pay-confirmed", amount: 300, status: "PAID", paidAt: new Date(), creditNote: null },
      { id: "pay-draft", amount: 200, status: "DRAFT", paidAt: new Date(), creditNote: null },
    ];
    prisma.invoice.findUnique.mockImplementation(async (args: any) => ({
      ...baseInvoiceFixture({ subtotal: 500, total: 500 }),
      payments: paymentRows.filter((p) => matchesStatus(p.status, args?.include?.payments?.where)),
    }));
    prisma.tenantConfig.findUnique.mockResolvedValue(TENANT_CONFIG as any);

    const service = await makeService(prisma, makeStorage(), null);
    await service.generateAndUpload("inv-1");

    expect(mockCapturedInvoice).not.toBeNull();
    // "Amount paid" as the template will show it: an explicit CONFIRMED total when
    // the service computes one, otherwise the sum of the rows it handed over (which
    // is what the template sums today). Either way it must be the confirmed $300 —
    // leaving the customer-facing Balance Due at the true $200, not $0.
    const rows: any[] = mockCapturedInvoice.payments ?? [];
    const rowSum = rows.reduce((s, p) => s + Number(p.amount), 0);
    const shownPaid =
      mockCapturedInvoice.totalPaid != null ? Number(mockCapturedInvoice.totalPaid) : rowSum;
    expect(shownPaid).toBe(300);
  });

  it("REG-B421: splits a CREDIT_NOTE and ADVANCE payment out of the cash-only totalPaid", async () => {
    const prisma = createMockPrisma();
    // A credit-note application and an advance application both create a real
    // PAID InvoicePayment row — neither is cash the customer paid today, so
    // neither may land in totalPaid (the "Amount Paid" figure).
    const paymentRows = [
      {
        id: "pay-cash",
        amount: 232,
        status: "PAID",
        method: "CASH",
        paidAt: new Date(),
        creditNote: null,
      },
      {
        id: "pay-credit",
        amount: 638,
        status: "PAID",
        method: "CREDIT_NOTE",
        paidAt: new Date(),
        creditNote: { creditNoteNumber: "CN-1042", reason: "Return" },
      },
      {
        id: "pay-advance",
        amount: 100,
        status: "PAID",
        method: "ADVANCE",
        paidAt: new Date(),
        creditNote: null,
      },
    ];
    prisma.invoice.findUnique.mockImplementation(async (args: any) => ({
      ...baseInvoiceFixture({ subtotal: 970, total: 970 }),
      payments: paymentRows.filter((p) => matchesStatus(p.status, args?.include?.payments?.where)),
    }));
    prisma.tenantConfig.findUnique.mockResolvedValue(TENANT_CONFIG as any);

    const service = await makeService(prisma, makeStorage(), null);
    await service.generateAndUpload("inv-1");

    expect(mockCapturedInvoice).not.toBeNull();
    expect(Number(mockCapturedInvoice.totalPaid)).toBe(232);
    expect(Number(mockCapturedInvoice.creditApplied)).toBe(638);
    expect(Number(mockCapturedInvoice.advanceApplied)).toBe(100);
  });
});

describe("InvoicePdfService.generateAndUpload — hide-original-price setting (T-B103, R9, REG-B103)", () => {
  beforeEach(() => {
    mockCapturedInvoice = null;
    jest.clearAllMocks();
  });

  it("REG-B103: passes the tenant's invoice.hideOriginalPrice setting through to the template", async () => {
    const prisma = createMockPrisma();
    prisma.invoice.findUnique.mockResolvedValue(baseInvoiceFixture() as any);
    prisma.tenantConfig.findUnique.mockResolvedValue(TENANT_CONFIG as any);

    const service = await makeService(prisma, makeStorage(), "true");
    await service.generateAndUpload("inv-1");

    expect(mockCapturedInvoice).not.toBeNull();
    // RED today: invoice-pdf.service.ts never reads the setting at all, so neither
    // shape below is ever populated. Without it the renderer cannot honour R9's
    // "respecting the tenant hide-original setting" — the promo/original-price
    // decision itself is proven against the helper below.
    const hideOriginalPrice =
      mockCapturedInvoice.hideOriginalPrice === true ||
      mockCapturedInvoice.tenant?.hideOriginalPrice === true;
    expect(hideOriginalPrice).toBe(true);
  });

  // Owner ruling 2026-11-04: invoice.hidePerPiece rides the template payload like hideOriginalPrice (read once per render).
  it("passes the tenant's invoice.hidePerPiece setting through to the template", async () => {
    const prisma = createMockPrisma();
    prisma.invoice.findUnique.mockResolvedValue(baseInvoiceFixture() as any);
    prisma.tenantConfig.findUnique.mockResolvedValue(TENANT_CONFIG as any);

    const service = await makeService(prisma, makeStorage(), null, "true");
    await service.generateAndUpload("inv-1");

    expect(mockCapturedInvoice.hidePerPiece).toBe(true);
  });

  it("an unset invoice.hidePerPiece leaves the Per piece column on", async () => {
    const prisma = createMockPrisma();
    prisma.invoice.findUnique.mockResolvedValue(baseInvoiceFixture() as any);
    prisma.tenantConfig.findUnique.mockResolvedValue(TENANT_CONFIG as any);

    const service = await makeService(prisma, makeStorage(), null);
    await service.generateAndUpload("inv-1");

    expect(mockCapturedInvoice.hidePerPiece).toBe(false);
  });

  // W-1485 PR2b/2c: invoice.hideSectionSubtotals rides the template payload from the one layout read.
  it("passes invoice.hideSectionSubtotals through to the template; unset leaves the subtotals on", async () => {
    const prisma = createMockPrisma();
    prisma.invoice.findUnique.mockResolvedValue(baseInvoiceFixture() as any);
    prisma.tenantConfig.findUnique.mockResolvedValue(TENANT_CONFIG as any);
    const on = await makeService(prisma, makeStorage(), null, null, {
      "invoice.hideSectionSubtotals": "true",
    });
    await on.generateAndUpload("inv-1");
    expect(mockCapturedInvoice.hideSectionSubtotals).toBe(true);

    const off = await makeService(prisma, makeStorage(), null);
    await off.generateAndUpload("inv-1");
    expect(mockCapturedInvoice.hideSectionSubtotals).toBe(false);
  });

  // W-1367 PR-3: invoice.showCategorySummary rides the template payload from the same layout read; absent = off.
  it("passes invoice.showCategorySummary through to the template; unset leaves it off", async () => {
    const prisma = createMockPrisma();
    prisma.invoice.findUnique.mockResolvedValue(baseInvoiceFixture() as any);
    prisma.tenantConfig.findUnique.mockResolvedValue(TENANT_CONFIG as any);
    const on = await makeService(prisma, makeStorage(), null, null, {
      "invoice.showCategorySummary": "true",
    });
    await on.generateAndUpload("inv-1");
    expect(mockCapturedInvoice.showCategorySummary).toBe(true);

    const off = await makeService(prisma, makeStorage(), null);
    await off.generateAndUpload("inv-1");
    expect(mockCapturedInvoice.showCategorySummary).toBe(false);
  });
});

// R6a (T10b): the Paid / Balance Due switches ride the template props from the one layout read.
describe("InvoicePdfService.generateAndUpload - Paid / Balance Due switches (R6a, T10b)", () => {
  const paymentRows = [
    {
      id: "p-cash",
      amount: 50,
      status: "PAID",
      method: "CASH",
      paidAt: new Date(),
      creditNote: null,
    },
    {
      id: "p-credit",
      amount: 40,
      status: "PAID",
      method: "CREDIT_NOTE",
      paidAt: new Date(),
      creditNote: { creditNoteNumber: "CN-7", reason: "Return" },
    },
    {
      id: "p-adv",
      amount: 20,
      status: "PAID",
      method: "ADVANCE",
      paidAt: new Date(),
      creditNote: null,
    },
  ];

  async function render(extraConfig: Record<string, string>) {
    mockCapturedInvoice = null;
    const prisma = createMockPrisma();
    const row = (args: any) => ({
      ...baseInvoiceFixture({ subtotal: 200, total: 200 }),
      payments: paymentRows.filter((p) => matchesStatus(p.status, args?.include?.payments?.where)),
    });
    prisma.invoice.findUnique.mockImplementation(async (args: any) => row(args));
    prisma.tenantConfig.findUnique.mockResolvedValue(TENANT_CONFIG as any);
    const service = await makeService(prisma, makeStorage(), null, null, extraConfig);
    await service.generateAndUpload("inv-1");
    return { props: mockCapturedInvoice, source: row({}) };
  }

  it("passes the two switches to the template props (absent = false)", async () => {
    const off = (await render({})).props;
    expect([off.hideAmountPaid, off.hideBalanceDue]).toEqual([false, false]);
    const on = (
      await render({ "invoice.hideAmountPaid": "true", "invoice.hideBalanceDue": "true" })
    ).props;
    expect([on.hideAmountPaid, on.hideBalanceDue]).toEqual([true, true]);
  });

  // The Lead's pin: a switch hides LINES only, it never changes a figure.
  it("a switch hides lines only: total, paid, credit, advance and balance are identical across all 4 combinations, in the PDF props and the email payload", async () => {
    const combos = [
      [false, false],
      [true, false],
      [false, true],
      [true, true],
    ] as const;
    const figures: unknown[] = [];
    const visibility: unknown[] = [];
    for (const [paid, balance] of combos) {
      const cfg: Record<string, string> = {};
      if (paid) cfg["invoice.hideAmountPaid"] = "true";
      if (balance) cfg["invoice.hideBalanceDue"] = "true";
      const { props, source } = await render(cfg);
      const email = buildInvoiceEmailPayload(
        { ...source, customer: { businessName: "Acme" } },
        {
          recipientEmail: "a@example.com",
          pdfUrl: undefined,
          attachment: undefined,
          hideOriginalPrice: false,
          hideAmountPaid: paid,
          hideBalanceDue: balance,
        },
      );
      figures.push({
        pdf: {
          total: Number(props.total),
          totalPaid: props.totalPaid,
          creditApplied: props.creditApplied,
          advanceApplied: props.advanceApplied,
          payments: props.payments.length,
        },
        email: {
          total: email.total,
          totalPaid: email.totalPaid,
          creditApplied: email.creditApplied,
          advanceApplied: email.advanceApplied,
          balanceDue: email.balanceDue,
        },
      });
      visibility.push(
        pdfTotalsVisibility({
          hideAmountPaid: props.hideAmountPaid,
          hideBalanceDue: props.hideBalanceDue,
          totalPaid: props.totalPaid,
          paymentCount: props.payments.length,
        }),
      );
    }
    expect(figures[0]).toEqual({
      pdf: { total: 200, totalPaid: 50, creditApplied: 40, advanceApplied: 20, payments: 3 },
      email: { total: 200, totalPaid: 50, creditApplied: 40, advanceApplied: 20, balanceDue: 90 },
    });
    for (const f of figures) expect(f).toEqual(figures[0]);
    // only the visible rows differ; both on = today's output
    expect(visibility).toEqual([
      {
        amountPaidRow: true,
        balanceDueRow: true,
        paymentHistory: true,
        statusBadge: true,
        paidDate: true,
        paymentFact: true,
      },
      {
        amountPaidRow: false,
        balanceDueRow: true,
        paymentHistory: false,
        statusBadge: true,
        paidDate: false,
        paymentFact: false,
      },
      {
        amountPaidRow: true,
        balanceDueRow: false,
        paymentHistory: true,
        statusBadge: true,
        paidDate: true,
        paymentFact: true,
      },
      {
        amountPaidRow: false,
        balanceDueRow: false,
        paymentHistory: false,
        statusBadge: true,
        paidDate: false,
        paymentFact: false,
      },
    ]);
  });
});

/**
 * The stored key is deterministic per invoice, so the `pdfUrl` pointer only needs writing
 * when it differs from what is already stored. A repeat render must not write the row
 * again (each write moves `updatedAt`). Invalidation elsewhere nulls `pdfUrl`, so a null
 * stored value still gets exactly one write. Render and upload are unchanged either way.
 */
describe("InvoicePdfService.getOrGenerate — pointer written only on change", () => {
  beforeEach(() => {
    mockCapturedInvoice = null;
    jest.clearAllMocks();
  });

  async function renderWithStoredPointer(pdfUrl: string | null) {
    const prisma = createMockPrisma();
    prisma.invoice.findUnique.mockResolvedValue(baseInvoiceFixture({ pdfUrl }) as any);
    prisma.tenantConfig.findUnique.mockResolvedValue(TENANT_CONFIG as any);
    const storage = makeStorage();
    const service = await makeService(prisma, storage, null);
    const url = await service.getOrGenerate("inv-1");
    return { prisma, storage, url };
  }

  /**
   * Row 502: the pointer is written by ONE tenant-scoped raw UPDATE of pdfUrl only (no Prisma update, which
   * would move updatedAt, the H4 edit token).
   */
  function expectPointerWrite(prisma: any) {
    expect(prisma.invoice.update).not.toHaveBeenCalled();
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    const [strings, ...values] = prisma.$executeRaw.mock.calls[0];
    expect(strings.join("?")).toBe(
      'UPDATE "Invoice" SET "pdfUrl" = ? WHERE id = ? AND "tenantId" = ?',
    );
    expect(values).toEqual([invoicePdfStorageKey("inv-1"), "inv-1", expect.any(String)]);
  }

  it("writes the pointer once when none is stored", async () => {
    const { prisma, storage } = await renderWithStoredPointer(null);

    expect(storage.upload).toHaveBeenCalledTimes(1);
    expectPointerWrite(prisma);
  });

  it("does not write the row again when the stored pointer already equals the key", async () => {
    const { prisma, storage, url } = await renderWithStoredPointer(invoicePdfStorageKey("inv-1"));

    // Still renders and uploads fresh, and still hands back a presigned URL.
    expect(storage.upload).toHaveBeenCalledTimes(1);
    expect(storage.upload).toHaveBeenCalledWith(
      invoicePdfStorageKey("inv-1"),
      expect.any(Buffer),
      "application/pdf",
    );
    expect(url).toBe("https://cdn.example.com/invoice-pdfs/inv-1.pdf");
    expect(prisma.invoice.update).not.toHaveBeenCalled();
    expect(prisma.invoice.updateMany).not.toHaveBeenCalled();
  });

  it("a tenant-less invoice writes no pointer and warns (never a silent cache miss)", async () => {
    const prisma = createMockPrisma();
    prisma.invoice.findUnique.mockResolvedValue(
      baseInvoiceFixture({ pdfUrl: null, tenantId: null }) as any,
    );
    prisma.tenantConfig.findUnique.mockResolvedValue(TENANT_CONFIG as any);
    const service = await makeService(prisma, makeStorage(), null);
    const warn = jest.spyOn((service as any).logger, "warn").mockImplementation(() => undefined);
    await service.getOrGenerate("inv-1");
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("PDF pointer not written"));
  });

  it("writes the pointer once when the stored value is a different key", async () => {
    const { prisma } = await renderWithStoredPointer("invoice-pdfs/some-older-key.pdf");

    expectPointerWrite(prisma);
  });
});

describe("InvoicePdfService — per-piece word on a pieces-layout line (SA-1029 A-1 PDF-R2)", () => {
  beforeEach(() => {
    mockCapturedInvoice = null;
    jest.clearAllMocks();
  });

  it("PDF-R2: a pieces-layout Bag line with an MSRP hands the template the Bag word, so the note prints /bag", async () => {
    const prisma = createMockPrisma();
    const fixture = baseInvoiceFixture({ status: "SENT", subtotal: 96, total: 96 });
    // Issued with a Piece/1 snapshot: reads in pieces. 2 boxes of 24 @ $48.00, the word frozen as Bag, MSRP $3.49.
    fixture.items = [
      {
        ...fixture.items[0],
        description: "Acme case",
        qty: 48, // pieces: a line that carries a split stores its qty in pieces
        boxes: 2,
        pieces: 0,
        unitsPerBox: 24,
        unitPrice: 48,
        subtotal: 96,
        originalPrice: null,
        priceType: "STANDARD",
        promoFreeUnits: null,
        msrp: 3.49,
        invoiceUnitLabel: "Piece",
        invoiceUnitFactor: 1,
        baseLabel: "Bag",
        productId: "p1",
      } as never,
    ];
    prisma.invoice.findUnique.mockResolvedValue(fixture as any);
    prisma.tenantConfig.findUnique.mockResolvedValue(TENANT_CONFIG as any);

    const service = await makeService(prisma, makeStorage(), null);
    await service.generateAndUpload("inv-1");

    const item = mockCapturedInvoice.items[0];
    expect(item.display?.layout).toBe("pieces");
    // the template prints `MSRP {fmt(item.msrp)}/{baseUnitSuffix(item.perBaseUnit)}` (pinned in invoice-pdf-per-piece.spec.ts)
    expect(baseUnitSuffix(item.perBaseUnit)).toBe("bag");
  });
});

/**
 * R9's renderer half. `./invoice-pdf-template` is swapped out wholesale by
 * apps/api/package.json's moduleNameMapper, so the .tsx never executes under Jest and
 * no markup assertion is possible here; the two display DECISIONS the requirement is
 * about live in ./invoice-pdf-item (a contract stub today) and are asserted directly.
 *
 * Reference behaviour = the web invoice detail renderer,
 * apps/web/app/(dashboard)/invoices/[id]/page.tsx :2408-2481 ("{N} free" note; struck
 * original price for SPECIAL / DISCOUNTED / PROMO / adjusted-down MANUAL lines, hidden
 * when the tenant hid original prices, and never shown for a MANUAL upsell).
 */
describe("invoice-pdf-item — BOGO/promo line display (T-B103, R9, REG-B103)", () => {
  const bogoLine = {
    qty: 6,
    unitPrice: 10,
    originalPrice: 12,
    priceType: "PROMO",
    promoFreeUnits: 1,
  };

  it('REG-B103: promoNote names the free units ("1 free") and is null on a line with none', () => {
    // Without the note, a BOGO line's reduced subtotal ($50 for 6 units, not $60)
    // reads to the customer as a pricing error.
    expect(promoNote(bogoLine)).toBe("1 free");
    expect(promoNote({ ...bogoLine, promoFreeUnits: 0 })).toBeNull();
    expect(promoNote({ qty: 6, unitPrice: 10, priceType: "MANUAL" })).toBeNull();
  });

  it("REG-B103: showOriginalPrice strikes the pre-promo price, obeys the tenant hide setting, and never exposes an upsell's lower base", () => {
    expect(showOriginalPrice(bogoLine, false)).toBe(true);
    // The tenant turned original prices off — the strike must disappear with it.
    expect(showOriginalPrice(bogoLine, true)).toBe(false);
    // Nothing to strike.
    expect(showOriginalPrice({ ...bogoLine, originalPrice: null }, false)).toBe(false);
    // MANUAL upsell: charged ABOVE the base price — the web renderer deliberately
    // shows no strikethrough, so the buyer never sees the lower base.
    expect(
      showOriginalPrice({ unitPrice: 15, originalPrice: 12, priceType: "MANUAL" }, false),
    ).toBe(false);
    // MANUAL adjusted DOWN keeps the strike (the "Adjusted" branch of the reference).
    expect(showOriginalPrice({ unitPrice: 9, originalPrice: 12, priceType: "MANUAL" }, false)).toBe(
      true,
    );
  });

  it("B17 (SA-1072): a tier price above list never strikes the lower list price", () => {
    expect(
      showOriginalPrice({ unitPrice: 12, originalPrice: 10, priceType: "SPECIAL" }, false),
    ).toBe(false);
  });

  it.each(["SPECIAL", "DISCOUNTED"])(
    "B19 (SA-1072): a %s line below list still strikes it",
    (priceType) => {
      expect(showOriginalPrice({ unitPrice: 8, originalPrice: 10, priceType }, false)).toBe(true);
    },
  );
});

describe("invoice-pdf-item — qty cell text (B653)", () => {
  it('REG-B653-pdf: a units_v1 line (boxes = unit count, pieces = 0, unitLabel "Case") reads "N Case(s)", never "N boxes"', () => {
    expect(qtyCellText({ qty: 36, boxes: 3, pieces: 0, unitLabel: "Case" })).toBe("3 Cases");
    // Singular stays unpluralized — same rule formatQtySplit already applies to boxLabel.
    expect(qtyCellText({ qty: 12, boxes: 1, pieces: 0, unitLabel: "Case" })).toBe("1 Case");
  });

  it('REG-B653-pdf: a factor-1 units_v1 line (boxes AND pieces null) names its unit — "5 Bag", never a bare "5"', () => {
    // buildInvoiceUnitLine: factor === 1 stores boxes: null, pieces: null (a
    // factor-1 unit is per-piece and snapshots as such). qtyCellText now shares
    // invoiceLineQtyText (@routeflow/pricing) with web and mobile, which reads the
    // unit off `unitLabel` directly when there's no split to attach a boxLabel to —
    // web parity (apps/web/lib/invoice-line-unit.ts), review follow-up to B653.
    expect(qtyCellText({ qty: 5, boxes: null, pieces: null, unitLabel: "Bag" })).toBe("5 Bag");
  });

  it('REG-B653-pdf: an ordinary boxed line (no unitLabel) is unchanged — still "boxes"/"pcs"', () => {
    expect(qtyCellText({ qty: 27, boxes: 2, pieces: 3 })).toBe("2 boxes + 3 pcs");
    expect(qtyCellText({ qty: 27, boxes: 2, pieces: 3, unitLabel: null })).toBe("2 boxes + 3 pcs");
  });

  it("REG-B653-pdf: a plain non-boxed line is unaffected", () => {
    expect(qtyCellText({ qty: 5, boxes: null, pieces: null })).toBe("5");
  });
});

// `./invoice-pdf-template` is replaced wholesale by apps/api/test/__mocks__/invoice-pdf-template.js
// under Jest (see this file's header), so the real .tsx renderer never executes and no assertion
// above can prove it actually WIRES unitLabel into qtyCellText — only that qtyCellText itself is
// correct. Source-pinned instead (readFileSync pattern per
// apps/mobile/__tests__/credit-limit-wiring.test.ts): today the template could revert to
// `qtyCellText({ qty, boxes, pieces })` with no unitLabel and every other B653 test would stay
// green.
describe("invoice-pdf-template — qtyCellText wiring (B653)", () => {
  it("the qty column's qtyCellText call passes unitLabel: item.unitLabel", () => {
    const src = readFileSync(join(__dirname, "invoice-pdf-template.tsx"), "utf8");
    const at = src.indexOf("qtyCellText({");
    expect(at).toBeGreaterThan(-1);
    const call = src.slice(at, src.indexOf("})", at) + 2);
    expect(call).toMatch(/unitLabel:\s*item\.unitLabel/);
  });
});

describe("InvoicePdfService.generateAndUpload — tenant scope (REG-B188)", () => {
  beforeEach(() => {
    mockCapturedInvoice = null;
    jest.clearAllMocks();
  });

  it("REG-B188: the renderer reads the invoice only through forTenant(); another tenant's id is NotFound", async () => {
    const prisma = createMockPrisma();
    // The root client would return the other tenant's row; the tenant-scoped client does not see it.
    const rootFind = prisma.invoice.findUnique;
    rootFind.mockResolvedValue(baseInvoiceFixture({ id: "inv-other-tenant" }) as any);
    const scopedFind = jest.fn().mockResolvedValue(null);
    (prisma as any).forTenant = jest.fn().mockReturnValue({ invoice: { findUnique: scopedFind } });
    const storage = makeStorage();
    const service = await makeService(prisma, storage, null);

    await expect(service.getOrGenerate("inv-other-tenant")).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(scopedFind).toHaveBeenCalledTimes(1);
    expect(rootFind).not.toHaveBeenCalled();
    expect(storage.upload).not.toHaveBeenCalled();
  });
});

describe("InvoicePdfService.generateAndUpload - section totals guard (W-1485)", () => {
  const item = (id: string, subtotal: number, productCategoryLabel: string | null) => ({
    ...baseInvoiceFixture().items[0],
    id,
    subtotal,
    productCategoryLabel,
  });
  const grouped = (subtotal: number, lineGrouping: string | null = "category") =>
    baseInvoiceFixture({
      lineGrouping,
      subtotal,
      total: subtotal,
      items: [item("i1", 10, "Snacks"), item("i2", 5, null)],
    });

  async function warnsFor(inv: any) {
    const prisma = createMockPrisma();
    prisma.invoice.findUnique.mockResolvedValue(inv as any);
    prisma.tenantConfig.findUnique.mockResolvedValue(TENANT_CONFIG as any);
    const service = await makeService(prisma, makeStorage(), null);
    const warn = jest.spyOn((service as any).logger, "warn").mockImplementation(() => undefined);
    await service.generateAndUpload("inv-1");
    return warn.mock.calls.filter(([m]) => String(m).includes("section totals"));
  }

  it("logs exactly one warning when the sections do not add up to the stored subtotal", async () => {
    expect(await warnsFor(grouped(16))).toHaveLength(1);
    expect(await warnsFor(grouped(15.01))).toHaveLength(1); // one cent
  });

  it("logs nothing when they reconcile or the invoice is not grouped", async () => {
    expect(await warnsFor(grouped(15))).toHaveLength(0);
    expect(await warnsFor(grouped(16, null))).toHaveLength(0);
  });
});

describe("InvoicePdfService: Total by product (W-2719)", () => {
  const flavor = (id: string, variantName: string, qty: number, parentTenant = "tenant-1") => ({
    ...baseInvoiceFixture().items[0],
    id: `item-${id}`,
    productId: id,
    description: variantName,
    qty,
    product: {
      id,
      name: variantName,
      variantName,
      parentProductId: "fam",
      tenantId: "tenant-1",
      parent: { name: "Acme Pod", tenantId: parentTenant },
      unit: "each",
      unitsPerBox: null,
    },
  });

  async function render(places: string | null, parentTenant?: string) {
    mockCapturedInvoice = null;
    const prisma = createMockPrisma() as any;
    prisma.invoice.findUnique.mockResolvedValue(
      baseInvoiceFixture({
        items: [flavor("a", "Grape", 12, parentTenant), flavor("b", "Lime", 8, parentTenant)],
      }),
    );
    const service = await makeService(
      prisma,
      makeStorage(),
      null,
      null,
      places == null ? {} : { "invoice.productTotalsPlaces": places },
    );
    await service.generateAndUpload("inv-1");
    return mockCapturedInvoice;
  }

  it("hands the template the family rows when the business picked the invoice PDF", async () => {
    const model = await render('["invoicePdf"]');
    expect(model.productTotals).toEqual([
      expect.objectContaining({ name: "Acme Pod", headline: "20 pcs" }),
    ]);
  });

  it.each([null, "[]", '["packingSlip","receipt"]'])(
    "adds nothing when the invoice PDF is not picked (%s)",
    async (places) => {
      expect(await render(places)).not.toHaveProperty("productTotals");
    },
  );

  it("adds up a picked product line, and nothing when its setting can't be read as a list", async () => {
    const loose = (id: string, name: string) => {
      const item = flavor(id, name, 5);
      return { ...item, product: { ...item.product, name, parentProductId: null, parent: null } };
    };
    const kits = [loose("a", "Acme Kit 30K Mango 5-CT"), loose("b", "Acme Kit 30K Lime 5-CT")];
    const names = async (picked: string) => {
      mockCapturedInvoice = null;
      const prisma = createMockPrisma() as any;
      prisma.invoice.findUnique.mockResolvedValue(baseInvoiceFixture({ items: kits }));
      const service = await makeService(prisma, makeStorage(), null, null, {
        "invoice.productTotalsPlaces": '["invoicePdf"]',
        "invoice.productLines": picked,
      });
      await service.generateAndUpload("inv-1");
      return mockCapturedInvoice.productTotals?.map((r: any) => [r.name, r.headline]);
    };
    const line = { name: "Acme Kit 30K", products: kits.map((k) => k.product.name) };
    expect(await names(JSON.stringify([line]))).toEqual([["Acme Kit 30K", "10 pcs"]]);
    expect(await names("[]")).toBeUndefined();
    expect(await names("{")).toBeUndefined();
  });

  it("never hands over another business's family name", async () => {
    const model = await render('["invoicePdf"]', "tenant-2");
    // two different products and no shared family: nothing to add up
    expect(model).not.toHaveProperty("productTotals");
  });

  it("the template prints the rows between the category summary and the totals", () => {
    const src = readFileSync(join(__dirname, "invoice-pdf-template.tsx"), "utf8");
    const list = src.indexOf("<PdfProductTotals rows={invoice.productTotals}");
    expect(list).toBeGreaterThan(src.indexOf("Summary by category"));
    expect(list).toBeLessThan(src.indexOf("{/* Totals */}"));
  });
});
