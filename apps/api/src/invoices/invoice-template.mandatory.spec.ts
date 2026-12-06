/**
 * W-1486 T5 (R4): the locked sections of the invoice template always print. With every switch in the editor's list
 * turned to its hiding value, the PDF still shows the invoice's identity, the letterhead, Bill To, each line's own
 * figures and how the total is made.
 *
 * "Everything off" is built from `INVOICE_TEMPLATE_SECTIONS` (packages/types/api/invoice-template.ts), not typed here,
 * so a switch added to the list later is covered with no edit to this file. The checks are keyed by section id, and the
 * keys must equal the list's locked ids both ways, so a new locked section cannot land unchecked. Each check runs on two
 * trees from the real template (testing/invoice-pdf-template-tree.ts):
 *   - the template given everything off directly;
 *   - the props `InvoicePdfService.generateAndUpload` builds with every switch's SystemConfig key at its hiding value.
 *     That catches a switch the service applies before the template (`hideBarcodes`, `showAccountBalance`) or one
 *     it forwards by its explicit pick.
 * The locked list is the spec's §3, which SA-C took as answer (a) to Q2 (7288159670).
 * Value-loads @routeflow/types as invoice-template.parity.spec.ts does: it runs in Jest, never in dist.
 */
let mockCapturedInvoice: Record<string, unknown> | null = null;

jest.mock("@react-pdf/renderer", () => ({
  ...jest.requireActual("@react-pdf/renderer"),
  renderToBuffer: jest.fn(async (element: { props?: { invoice?: Record<string, unknown> } }) => {
    mockCapturedInvoice = element?.props?.invoice ?? null;
    return Buffer.from("");
  }),
}));

import { Test } from "@nestjs/testing";
import type { InvoiceTemplateSection } from "@routeflow/types";
import { PrismaService } from "../prisma/prisma.service";
import { StorageService } from "../storage/storage.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { INVOICE_LAYOUT_KEYS } from "./invoice-layout";
import { InvoicePdfService } from "./invoice-pdf.service";
import {
  pdfTexts,
  renderInvoicePdfTree,
  walkPdfTree,
  type PdfEl,
} from "./testing/invoice-pdf-template-tree";

// eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
const shared = require("@routeflow/types") as {
  INVOICE_TEMPLATE_SECTIONS?: readonly InvoiceTemplateSection[];
};
const SECTIONS = shared.INVOICE_TEMPLATE_SECTIONS ?? [];

/** Each switch at the value that hides its section: a hide* key set true, a show* key set false. */
function everythingOff(): Record<string, boolean> {
  const off: Record<string, boolean> = {};
  for (const s of SECTIONS) {
    if (s.control.kind === "switch") off[s.control.field] = s.control.shownWhenAbsent;
  }
  return off;
}

/** The same switches as the SystemConfig rows the service reads (`getAll("invoice.")`). */
function everythingOffConfig(): Record<string, string> {
  const rows: Record<string, string> = {};
  for (const [field, value] of Object.entries(everythingOff())) {
    const key = (INVOICE_LAYOUT_KEYS as Record<string, string>)[field];
    if (!key) throw new Error(`switch ${field} has no SystemConfig key`);
    rows[key] = String(value);
  }
  return rows;
}

const TENANT = {
  businessName: "Acme Foods",
  addressLine1: "100 Market St",
  addressLine2: null,
  city: "Springfield",
  state: "IL",
  zip: "62701",
  country: null,
  phone: null,
  website: null,
  customerEmail: null,
  primaryColor: null,
  logoKey: null,
};

/**
 * T5's invoice: INV-9001 for an acme customer. Two lines (3 x $10.00 = $30.00 and 5 x $5.00 = $25.00), so no line's
 * amount equals the Subtotal. Discount 5.00, tax 3.30 plus an Excise levy 1.20, shipping 2.00:
 * 55.00 - 5.00 + 4.50 + 2.00 = 56.50. A credit note of 10.00 and an advance of 4.50 are applied.
 */
const LINES = [
  {
    id: "line-1",
    description: "Sparkling Water 12pk",
    qty: 3,
    unitPrice: 10,
    discount: 0,
    taxRate: 0,
    subtotal: 30,
    boxes: null,
    pieces: null,
    unitsPerBox: null,
    notes: null,
    categoryTaxAmount: 1.2,
    trackedCategory: { id: "cat-excise", name: "Excise", taxType: null },
    product: { id: "p1", name: "Sparkling Water", barcode: null, sku: null, unitSku: null },
  },
  {
    id: "line-2",
    description: "Still Water 24pk",
    qty: 5,
    unitPrice: 5,
    discount: 0,
    taxRate: 0,
    subtotal: 25,
    boxes: null,
    pieces: null,
    unitsPerBox: null,
    notes: null,
    product: { id: "p2", name: "Still Water", barcode: null, sku: null, unitSku: null },
  },
];

const core = {
  id: "inv-9001",
  tenantId: "tenant-acme",
  invoiceNumber: "INV-9001",
  status: "SENT",
  issueDate: new Date("2026-11-30T12:00:00Z"),
  dueDate: new Date("2026-12-30T12:00:00Z"),
  subtotal: 55,
  discount: 5,
  taxAmount: 4.5,
  shippingFee: 2,
  total: 56.5,
  depositPercent: null,
  depositDueDate: null,
  notes: null,
  terms: null,
  shippingCarrier: null,
  shippingTrackingNumber: null,
  customer: {
    id: "cust-1",
    businessName: "Acme Corner Store",
    contactName: "Pat Doe",
    phone: null,
    addresses: [
      { line1: "200 Main St", city: "Springfield", state: "IL", zip: "62702", isDefault: true },
    ],
  },
  items: LINES,
  order: null,
};

/** The props the template gets when the switches are handed to it directly. */
const templateInvoice = (over: Record<string, unknown> = {}) => ({
  ...core,
  generatedAt: new Date("2026-11-30T15:00:00Z"),
  tenantZone: "UTC",
  tenant: TENANT,
  totalPaid: 0,
  creditApplied: 10,
  advanceApplied: 4.5,
  payments: [],
  ...everythingOff(),
  ...over,
});

/** The stored invoice the service reads: the credit and the advance come from its confirmed payments. */
const storedInvoice = () => ({
  ...core,
  payments: [
    {
      id: "p-cn",
      amount: 10,
      status: "PAID",
      method: "CREDIT_NOTE",
      paidAt: new Date("2026-11-30T13:00:00Z"),
      creditNote: { creditNoteNumber: "CN-7", reason: "Return" },
    },
    {
      id: "p-adv",
      amount: 4.5,
      status: "PAID",
      method: "ADVANCE",
      paidAt: new Date("2026-11-30T13:00:00Z"),
      creditNote: null,
    },
  ],
});

/** The template props `generateAndUpload` builds when SystemConfig holds `config`. */
async function serviceProps(config: Record<string, string>): Promise<Record<string, unknown>> {
  mockCapturedInvoice = null;
  const prisma = createMockPrisma();
  prisma.invoice.findUnique.mockResolvedValue(storedInvoice() as never);
  prisma.tenantConfig.findUnique.mockResolvedValue(TENANT as never);
  const systemConfig = {
    get: jest.fn(async (key: string) => config[key] ?? null),
    getAll: jest.fn(async () => ({ ...config })),
    set: jest.fn(),
  };
  const module = await Test.createTestingModule({
    providers: [
      InvoicePdfService,
      { provide: PrismaService, useValue: prisma },
      {
        provide: StorageService,
        useValue: {
          upload: jest.fn(),
          download: jest.fn(),
          presignedUrl: jest.fn(async () => "https://cdn.example.com/inv.pdf"),
        },
      },
      { provide: SystemConfigService, useValue: systemConfig },
    ],
  }).compile();
  await module.get(InvoicePdfService).generateAndUpload("inv-9001");
  if (!mockCapturedInvoice) throw new Error("the service rendered nothing");
  return mockCapturedInvoice;
}

/** The texts of one element's subtree. */
const subtreeTexts = (el: PdfEl) => pdfTexts(walkPdfTree(el.props?.children));

/**
 * A totals line: an element whose whole text is exactly a label and its figure. A bare "Subtotal" would also match the
 * line table's column header, so a hidden totals row could pass unseen.
 */
const hasRow = (tree: readonly PdfEl[], label: (l: string) => boolean, figure: string) =>
  tree.some((el) => {
    const t = subtreeTexts(el);
    return t.length === 2 && label(t[0]) && t[1] === figure;
  });
const is = (want: string) => (l: string) => l === want;

/** A line's own row (keyed by the line's id): exactly its description, quantity, unit price and amount, in order. */
const lineRow = (tree: readonly PdfEl[], id: string) =>
  tree.filter((el) => el.key === id).map(subtreeTexts);

const has = (tree: readonly PdfEl[], exact: string) => pdfTexts(tree).includes(exact);
const startsWith = (tree: readonly PdfEl[], prefix: string) =>
  pdfTexts(tree).some((t) => t.startsWith(prefix) && t.length > prefix.length);

type Check = [name: string, prints: (tree: readonly PdfEl[]) => boolean];

/** One entry per locked section of the list, by id. */
const LOCKED_CHECKS: Record<string, Check[]> = {
  letterhead: [
    ["the business name", (t) => has(t, "Acme Foods")],
    ["the business street", (t) => has(t, "100 Market St")],
    ["the business city, state and zip", (t) => has(t, "Springfield, IL 62701")],
  ],
  billTo: [
    ["the Bill To name", (t) => has(t, "Acme Corner Store")],
    ["the Bill To address", (t) => startsWith(t, "200 Main St, Springfield")],
  ],
  invoiceIdentity: [
    ["the INVOICE title", (t) => has(t, "INVOICE")],
    ["the invoice number", (t) => has(t, "INV-9001")],
    ["the invoice date", (t) => startsWith(t, "Invoice Date: ")],
  ],
  lineItems: [
    [
      "line 1's description, quantity, price and amount",
      (t) =>
        JSON.stringify(lineRow(t, "line-1")) ===
        JSON.stringify([["Sparkling Water 12pk", "3", "$10.00", "$30.00"]]),
    ],
    [
      "line 2's description, quantity, price and amount",
      (t) =>
        JSON.stringify(lineRow(t, "line-2")) ===
        JSON.stringify([["Still Water 24pk", "5", "$5.00", "$25.00"]]),
    ],
  ],
  totals: [
    ["the Subtotal row", (t) => hasRow(t, is("Subtotal"), "$55.00")],
    ["the Discount row", (t) => hasRow(t, is("Discount"), "-$5.00")],
    ["the Tax row", (t) => hasRow(t, is("Tax"), "$3.30")],
    ["the Excise levy row", (t) => hasRow(t, (l) => l.startsWith("Excise"), "$1.20")],
    ["the Shipping row", (t) => hasRow(t, is("Shipping"), "$2.00")],
    ["the Total row", (t) => hasRow(t, is("Total"), "$56.50")],
  ],
  creditsApplied: [
    ["the credit applied", (t) => hasRow(t, (l) => l.startsWith("Credit issued"), "-$10.00")],
    ["the advance applied", (t) => hasRow(t, is("Advance applied"), "-$4.50")],
  ],
  poweredBy: [
    ["Powered by RouteFlow", (t) => has(t, "Powered by RouteFlow")],
    ["the Generated stamp", (t) => startsWith(t, "Generated ")],
  ],
};

const CASES = Object.entries(LOCKED_CHECKS).flatMap(([id, checks]) =>
  checks.map(([name, prints]) => [`${id}: ${name}`, prints] as const),
);

describe("W-1486 T5: the locked sections print with every switch off", () => {
  it("everything-off comes from the list: at least the six layout switches, each at its hiding value", () => {
    const off = everythingOff();
    expect(Object.keys(off).length).toBeGreaterThanOrEqual(6);
    expect(off).toMatchObject({ hideBalanceDue: true, hideAmountPaid: true, hideBarcodes: true });
    expect(off.showAccountBalance).toBe(false);
  });

  it("checks every locked section of the list, and only those", () => {
    const locked = SECTIONS.filter((s) => s.control.kind === "locked").map((s) => s.id);
    expect(locked.length).toBeGreaterThan(0);
    expect(Object.keys(LOCKED_CHECKS).sort()).toEqual([...locked].sort());
  });

  describe("the template, given every switch off", () => {
    const tree = renderInvoicePdfTree(templateInvoice());

    it.each(CASES)("%s", (_name, prints) => {
      expect(prints(tree)).toBe(true);
    });

    // W-1470 PR-B: no server figures reach the template here, so the stored status's staff word prints.
    it("the status stamp prints the staff word of the stored status", () => {
      expect(has(tree, "Sent")).toBe(true);
    });

    it("a draft still prints its DRAFT badge and watermark", () => {
      const t = pdfTexts(renderInvoicePdfTree(templateInvoice({ variant: "draft" })));
      expect(t.filter((x) => x === "DRAFT")).toHaveLength(2);
    });

    it("the switches really hide their own lines: the fixture is not passing because nothing hides", () => {
      const on = renderInvoicePdfTree(templateInvoice({ hideBalanceDue: false }));
      expect(has(on, "Balance Due")).toBe(true);
      expect(has(tree, "Balance Due")).toBe(false);
    });
  });

  describe("the service's props, with every switch's SystemConfig row at its hiding value", () => {
    let props: Record<string, unknown>;
    let tree: PdfEl[];
    beforeAll(async () => {
      // Only the clock is faked: the stamp's "Due in N days" counts from a fixed tenant day.
      jest.useFakeTimers({
        now: new Date("2026-12-06T12:00:00Z"),
        doNotFake: [
          "nextTick",
          "setImmediate",
          "setTimeout",
          "setInterval",
          "clearTimeout",
          "clearInterval",
          "clearImmediate",
          "queueMicrotask",
          "performance",
        ],
      });
      props = await serviceProps(everythingOffConfig());
      tree = renderInvoicePdfTree(props);
    });
    afterAll(() => jest.useRealTimers());

    // Part-paid by credit and advance, Amount Paid hidden: the stamp drops "Partial" and says what is left (due 12-30).
    it("the status stamp prints the non-payment words, not Partial", () => {
      expect(has(tree, "Sent · Due in 24 days")).toBe(true);
      expect(pdfTexts(tree).some((x) => x.startsWith("Partial"))).toBe(false);
    });

    it("the service read the rows: each forwarded switch reaches the template at its hiding value", () => {
      expect(props).toMatchObject({
        hideOriginalPrice: true,
        hidePerPiece: true,
        hideAmountPaid: true,
        hideBalanceDue: true,
      });
    });

    it.each(CASES)("%s", (_name, prints) => {
      expect(prints(tree)).toBe(true);
    });

    it("the rows really hide: with no rows the same invoice prints its Balance Due", async () => {
      expect(has(renderInvoicePdfTree(await serviceProps({})), "Balance Due")).toBe(true);
      expect(has(tree, "Balance Due")).toBe(false);
    });
  });
});
