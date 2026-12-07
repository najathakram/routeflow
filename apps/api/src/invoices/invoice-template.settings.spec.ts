/**
 * W-1486 PR-B+C: three template settings. footerText (plain text under the PDF footer and the invoice email),
 * hideDueTerms (the PDF's Due Date and Terms lines) and showPaymentInstructions (the How to pay block, only while
 * `howToPayApplies`). With none of them set an invoice prints exactly as before.
 */
let mockCapturedInvoice = null as Record<string, any> | null; // `as` stops TS narrowing it to null inside render()

jest.mock("@react-pdf/renderer", () => ({
  ...jest.requireActual("@react-pdf/renderer"),
  renderToBuffer: jest.fn(async (element: { props?: { invoice?: Record<string, any> } }) => {
    mockCapturedInvoice = element?.props?.invoice ?? null;
    return Buffer.from("");
  }),
}));

import { Test } from "@nestjs/testing";
import { validate } from "class-validator";
import { plainToInstance } from "class-transformer";
import { PrismaService } from "../prisma/prisma.service";
import { StorageService } from "../storage/storage.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { UpdateInvoiceSettingsDto } from "../system-config/dto/update-invoice-settings.dto";
import { createMockPrisma } from "../testing/prisma-mock";
import { InvoicePdfService } from "./invoice-pdf.service";
import { INVOICE_FOOTER_TEXT_MAX, parseInvoiceLayout } from "./invoice-layout";
import { pdfTexts, renderInvoicePdfTree } from "./testing/invoice-pdf-template-tree";

const INVOICE = {
  id: "inv-1",
  tenantId: "tenant-1",
  customerId: "cust-1",
  invoiceNumber: "INV-4001",
  status: "SENT",
  issueDate: new Date("2026-11-01T00:00:00.000Z"),
  dueDate: new Date("2026-12-01T00:00:00.000Z"),
  createdAt: new Date("2026-11-01T12:00:00.000Z"),
  paymentTermsLabel: "Net 30",
  subtotal: 50,
  taxAmount: 0,
  discount: 0,
  shippingFee: 0,
  total: 50,
  depositPercent: null,
  depositDueDate: null,
  notes: null,
  terms: null,
  pdfUrl: "invoice-pdfs/inv-1.pdf",
  customer: { id: "cust-1", businessName: "Acme Buyer", addresses: [] },
  items: [],
  payments: [],
  order: null,
};
const REMIT = { payToName: "Acme Foods LLC", bankName: "", notes: "" };

async function render(over: Record<string, unknown>, config: Record<string, string>) {
  mockCapturedInvoice = null;
  const prisma = createMockPrisma();
  prisma.invoice.findUnique.mockResolvedValue({ ...INVOICE, ...over } as any);
  prisma.invoice.findMany.mockResolvedValue([] as any);
  prisma.tenantConfig.findUnique.mockResolvedValue(null as any);
  const systemConfig = {
    get: jest.fn(async () => null),
    getAll: jest.fn(async () => config),
    getRemittanceConfig: jest.fn(async () => REMIT),
    set: jest.fn(),
  };
  const storage = {
    upload: jest.fn().mockResolvedValue(undefined),
    download: jest.fn().mockResolvedValue(Buffer.from("")),
    presignedUrl: jest.fn().mockResolvedValue("https://cdn.example.com/x.pdf"),
  };
  const module = await Test.createTestingModule({
    providers: [
      InvoicePdfService,
      { provide: PrismaService, useValue: prisma },
      { provide: StorageService, useValue: storage },
      { provide: SystemConfigService, useValue: systemConfig },
    ],
  }).compile();
  await module.get(InvoicePdfService).getOrGenerate("inv-1");
  // TS narrows the module `let` to null after the reset above; widen it back, then require a capture.
  const captured = mockCapturedInvoice as Record<string, any> | null;
  if (!captured) throw new Error("the template was not rendered with an invoice");
  return captured;
}

const treeOf = (props: Record<string, unknown>) =>
  pdfTexts(
    renderInvoicePdfTree({
      ...INVOICE,
      customer: { businessName: "Acme Buyer", addresses: [] },
      tenantZone: "UTC",
      generatedAt: new Date("2026-11-02T00:00:00.000Z"),
      ...props,
    }),
  );

describe("footerText", () => {
  it("is read from SystemConfig, trimmed, and handed to the PDF", async () => {
    const props = await render({}, { "invoice.footerText": "  Thank you, Acme.  " });
    expect(props.footerText).toBe("Thank you, Acme.");
  });

  it("prints in the PDF footer when set and nothing when empty", () => {
    expect(treeOf({ footerText: "Thank you, Acme." })).toContain("Thank you, Acme.");
    expect(treeOf({ footerText: "" })).not.toContain("");
    const base = treeOf({});
    expect(treeOf({ footerText: "" })).toEqual(base);
  });

  it("the DTO refuses text over the limit and takes text at it", async () => {
    const bad = plainToInstance(UpdateInvoiceSettingsDto, {
      footerText: "x".repeat(INVOICE_FOOTER_TEXT_MAX + 1),
    });
    expect((await validate(bad)).map((e) => e.property)).toEqual(["footerText"]);
    const ok = plainToInstance(UpdateInvoiceSettingsDto, {
      footerText: "x".repeat(INVOICE_FOOTER_TEXT_MAX),
    });
    expect(await validate(ok)).toEqual([]);
  });
});

describe("hideDueTerms", () => {
  it("off: the Due Date and Terms lines print (today)", () => {
    const t = treeOf({});
    expect(t.some((x) => x.startsWith("Due Date:"))).toBe(true);
    expect(t).toContain("Terms: Net 30");
  });

  it("on, open invoice: both lines are gone", () => {
    const t = treeOf({ hideDueTerms: true });
    expect(t.some((x) => x.startsWith("Due Date:"))).toBe(false);
    expect(t.some((x) => x.startsWith("Terms:"))).toBe(false);
  });

  it("on, paid at the till: still none (the one paid-at-sale rule decides, not the switch)", () => {
    const at = new Date("2026-11-01T12:00:00.000Z");
    const sale = {
      status: "PAID",
      order: { counterSale: true },
      payments: [{ createdAt: at, amount: 50, status: "CONFIRMED", method: "CASH" }],
    };
    expect(treeOf(sale).some((x) => x.startsWith("Due Date:"))).toBe(false);
    expect(treeOf({ ...sale, hideDueTerms: true }).some((x) => x.startsWith("Due Date:"))).toBe(
      false,
    );
  });

  it("is read from SystemConfig; absent = false", async () => {
    expect((await render({}, {})).hideDueTerms).toBe(false);
    expect((await render({}, { "invoice.hideDueTerms": "true" })).hideDueTerms).toBe(true);
  });
});

describe("showPaymentInstructions x howToPayApplies", () => {
  const at = new Date("2026-11-01T12:00:00.000Z");
  const paidAtSale = {
    status: "PAID",
    order: { counterSale: true },
    payments: [{ createdAt: at }],
  };
  const open = { status: "SENT" };
  const on = { "invoice.showPaymentInstructions": "true" };

  it.each([
    ["on, applies", on, open, true],
    ["on, does not apply (paid at the till)", on, paidAtSale, false],
    ["off, applies", {}, open, false],
    ["off, does not apply", {}, paidAtSale, false],
  ])("%s", async (_n, config, inv, printed) => {
    const props = await render(inv, config);
    expect(props.howToPay?.length > 0).toBe(printed);
    if (printed) expect(props.howToPay[0]).toMatchObject({ value: "Acme Foods LLC" });
  });

  it("the template prints the block from the rows it is given", () => {
    const rows = [{ field: "payToName", label: "Pay to", value: "Acme Foods LLC" }];
    expect(treeOf({ howToPay: rows }).join("|")).toContain("How to pay");
    expect(treeOf({}).join("|")).not.toContain("How to pay");
  });
});

describe("defaults", () => {
  it("a tenant with none of the three keys reads off / empty", () => {
    const l = parseInvoiceLayout({});
    expect([l.hideDueTerms, l.showPaymentInstructions, l.footerText]).toEqual([false, false, ""]);
  });

  it("an invoice with no new settings hands the PDF no new keys' effect", async () => {
    const props = await render({}, {});
    expect(props.footerText).toBe("");
    expect(props.howToPay).toBeUndefined();
  });
});
