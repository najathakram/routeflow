let mockCapturedInvoice: any = null;

jest.mock("@react-pdf/renderer", () => ({
  renderToBuffer: jest.fn(async (element: any) => {
    mockCapturedInvoice = element?.props?.invoice ?? null;
    return Buffer.from("");
  }),
}));

import { Test } from "@nestjs/testing";
import { InvoicePdfService } from "./invoice-pdf.service";
import { SEND_SNAPSHOT_INCLUDE } from "./invoice-send-snapshot";
import type { InvoiceAccountBalance } from "../customers/invoice-account-balance";
import { PrismaService } from "../prisma/prisma.service";
import { StorageService } from "../storage/storage.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { createMockPrisma } from "../testing/prisma-mock";

/**
 * SA-1197: the invoice PDF's account block. The template is jest-mocked wholesale (as in invoice-pdf.service.spec.ts),
 * so these read the props the service hands it: `accountRows` is the server's row list (accountBlockRows), present only
 * when there is something to print.
 */

const INVOICE = {
  id: "inv-1",
  tenantId: "tenant-1",
  customerId: "cust-1",
  invoiceNumber: "INV-3001",
  status: "SENT",
  issueDate: new Date("2026-11-01T00:00:00.000Z"),
  dueDate: new Date("2026-12-01T00:00:00.000Z"),
  createdAt: new Date("2026-11-01T12:00:00.000Z"),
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
  customer: {
    id: "cust-1",
    businessName: "Acme Buyer",
    contactName: null,
    phone: null,
    isWalkIn: null,
    addresses: [],
  },
  items: [],
  payments: [],
  order: null,
};

async function render(opts: {
  config?: Record<string, string>;
  others?: { total: number }[];
  /** IF-4a: the customer's credit notes (owed mode reads them). */
  notes?: { id: string; amount: number; amountUsed: number; status: string }[];
  handed?: InvoiceAccountBalance;
  customer?: Record<string, unknown>;
  zone?: string;
  /** W-3531: a print by someone with a ready-made access. */
  access?: "INVOICES_ONLY" | "INVOICES_AND_PAYMENTS";
  invoice?: Record<string, unknown>;
  /** Runs inside the account block's open-set query (a slow render's clock moving on). */
  duringAccountRead?: () => void;
}) {
  mockCapturedInvoice = null;
  const prisma = createMockPrisma();
  prisma.invoice.findUnique.mockResolvedValue({
    ...INVOICE,
    ...opts.invoice,
    customer: { ...INVOICE.customer, ...(opts.customer ?? {}) },
  } as any);
  prisma.invoice.findMany.mockImplementation((async () => {
    opts.duringAccountRead?.();
    return (opts.others ?? []).map((o, i) => ({
      customerId: "cust-1",
      total: o.total,
      status: "SENT",
      dueDate: null,
      payments: [],
      id: `other-${i}`,
    }));
  }) as any);
  if (opts.notes) prisma.creditNote.findMany.mockResolvedValue(opts.notes as any);
  // The mock answers only the invoice's own tenant: a read aimed at any other tenant finds no config (M3).
  prisma.tenantConfig.findUnique.mockImplementation((async (args: any) =>
    args?.where?.tenantId === INVOICE.tenantId && opts.zone
      ? { timezone: opts.zone }
      : null) as any);
  const systemConfig = {
    get: jest.fn(async () => null),
    getAll: jest.fn(async () => opts.config ?? {}),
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
  const service = module.get(InvoicePdfService);
  const how = { account: opts.handed, access: opts.access };
  await service.getOrGenerate("inv-1", opts.handed || opts.access ? how : undefined);
  return {
    props: mockCapturedInvoice,
    findMany: prisma.invoice.findMany,
    configReads: prisma.tenantConfig.findUnique,
    uploads: storage.upload.mock.calls.map(([key]: any[]) => key),
    signed: storage.presignedUrl.mock.calls.map(([key]: any[]) => key),
    pointerWrites:
      prisma.$executeRaw.mock.calls.length + prisma.invoice.updateMany.mock.calls.length,
  };
}

const ON = { "invoice.showAccountBalance": "true" };

describe("InvoicePdfService: the account block (SA-1197)", () => {
  it("IF-4a: switch absent -> the block prints (on by default)", async () => {
    const { props, findMany } = await render({ others: [{ total: 30 }] });
    expect("accountRows" in props).toBe(true);
    expect(findMany).toHaveBeenCalledTimes(1);
  });

  it("T18: switch stored false -> no accountRows key and zero open-set reads (today's model)", async () => {
    const { props, findMany } = await render({
      config: { "invoice.showAccountBalance": "false" },
      others: [{ total: 30 }],
    });
    expect("accountRows" in props).toBe(false);
    expect(findMany).not.toHaveBeenCalled();
  });

  it("on, others owed -> the full block from one open-set read", async () => {
    const { props, findMany } = await render({ config: ON, others: [{ total: 30 }] });
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0][0].where).toMatchObject({
      customerId: "cust-1",
      id: { not: "inv-1" },
    });
    expect(props.accountRows.map((r: any) => [r.kind, r.amount])).toEqual([
      ["heading", null],
      ["others", 30],
      ["thisInvoice", 50],
      ["openBalance", 80],
    ]);
  });

  it("IF-4a (owner 2026-12-09): owed mode with credit 35.50 prints Credit available and Balance after credit 87.46", async () => {
    const { props } = await render({
      config: ON,
      others: [{ total: 72.96 }],
      notes: [{ id: "cn-1", amount: 35.5, amountUsed: 0, status: "ISSUED" }],
    });
    expect(props.accountRows.map((r: any) => [r.kind, r.amount])).toEqual([
      ["heading", null],
      ["others", 72.96],
      ["thisInvoice", 50],
      ["openBalance", 122.96],
      ["creditAvailable", 35.5],
      ["afterCredit", 87.46],
    ]);
  });

  it("T11: Balance Due hidden -> one 'Open balance on' row", async () => {
    const { props } = await render({
      config: { ...ON, "invoice.hideBalanceDue": "true" },
      others: [{ total: 30 }],
    });
    expect(props.accountRows.map((r: any) => [r.kind, r.amount])).toEqual([["openBalanceOn", 80]]);
  });

  it("T3: a handed result is printed as given and the service makes zero open-set reads", async () => {
    const handed: InvoiceAccountBalance = {
      show: true,
      others: 12,
      thisInvoice: 50,
      openBalance: 62,
      asOf: "2026-11-21",
      asOfAt: "2026-11-21T22:46:00.000Z",
      zone: "America/Chicago",
    };
    const { props, findMany } = await render({ config: ON, others: [{ total: 30 }], handed });
    expect(findMany).not.toHaveBeenCalled();
    expect(props.accountRows.find((r: any) => r.kind === "openBalance").amount).toBe(62);
  });

  it("D3-7: a handed read keeps its own time when the PDF is built a day later (a cached PDF's time)", async () => {
    const handed: InvoiceAccountBalance = {
      show: true,
      others: 30,
      thisInvoice: 50,
      openBalance: 80,
      asOf: "2026-11-21",
      asOfAt: "2026-11-21T22:46:00.000Z",
      zone: "America/Chicago",
    };
    const { props } = await render({ config: ON, handed });
    expect(props.accountRows[0].label).toBe(
      "Customer account balance as of Nov 21, 2026, 4:46 PM CST",
    );
  });

  it("item 10: a reprint with no handed read prints today's balance, read at the reprint's own clock", async () => {
    jest.useFakeTimers({ advanceTimers: true });
    try {
      jest.setSystemTime(new Date("2026-11-21T22:46:00.000Z"));
      const first = await render({ config: ON, others: [{ total: 30 }], zone: "America/Chicago" });
      // the next day 20 of the other invoice is paid: the reprint reads the balance as it is now
      jest.setSystemTime(new Date("2026-11-22T16:05:00.000Z"));
      const reprint = await render({
        config: ON,
        others: [{ total: 10 }],
        zone: "America/Chicago",
      });
      expect(first.props.accountRows[0].label).toBe(
        "Customer account balance as of Nov 21, 2026, 4:46 PM CST",
      );
      expect(reprint.props.accountRows[0].label).toBe(
        "Customer account balance as of Nov 22, 2026, 10:05 AM CST",
      );
      const open = (rows: { label: string; amount?: number }[]) =>
        rows.find((r) => r.label === "Open balance")?.amount;
      expect([open(first.props.accountRows), open(reprint.props.accountRows)]).toEqual([80, 60]);
    } finally {
      jest.useRealTimers();
    }
  });

  it("one render, one clock: a slow render prints the same minute on the account line and the Generated stamp", async () => {
    jest.useFakeTimers({ advanceTimers: true });
    try {
      jest.setSystemTime(new Date("2026-11-21T22:46:30.000Z"));
      // the render spans a minute boundary (barcodes, logo): the clock moves on during the account read's query
      const { props } = await render({
        config: ON,
        others: [{ total: 30 }],
        zone: "America/Chicago",
        duringAccountRead: () => jest.setSystemTime(new Date("2026-11-21T22:47:31.000Z")),
      });
      expect(props.accountRows[0].label).toBe(
        "Customer account balance as of Nov 21, 2026, 4:46 PM CST",
      );
      expect(new Date(props.generatedAt).toISOString()).toBe("2026-11-21T22:46:30.000Z");
    } finally {
      jest.useRealTimers();
    }
  });

  it("L4 (R-32, R-536): each render reads the zone once, through the one reader, and hands it to the account line", async () => {
    // with the account block on too. The zone comes from resolveZone (SA-738r: the one reader), whose read selects the
    // zone and nothing else; the letterhead read never selects it. The account reader takes the zone handed to it; the
    // item 10 test above pins that by its label (this mock has no ambient tenant, so a reader-side read would print UTC).
    const { configReads, props } = await render({
      config: ON,
      others: [{ total: 30 }],
      zone: "America/Chicago",
    });
    expect(props.accountRows.length).toBeGreaterThan(0);
    const selects = configReads.mock.calls.map(([args]: any[]) => args.select);
    expect(selects.filter((s: any) => s?.timezone)).toEqual([{ timezone: true }]);
    expect(configReads).toHaveBeenCalledTimes(2);
  });

  it("D3-8: the template gets the tenant's zone for the Generated stamp; no zone falls back to UTC", async () => {
    expect((await render({ zone: "America/Chicago" })).props.tenantZone).toBe("America/Chicago");
    expect((await render({})).props.tenantZone).toBe("UTC");
  });

  it("D3-8b: a stored zone the runtime does not know prints UTC on the stamp and the account line, never a 500", async () => {
    const { props } = await render({ config: ON, others: [{ total: 30 }], zone: "Not/AZone" });
    expect(props.tenantZone).toBe("UTC");
    expect(props.accountRows[0].label).toMatch(/ UTC$/);
  });

  it("D3-9: the zone read is scoped to the invoice's own tenant (M3: tenant isolation)", async () => {
    const { configReads } = await render({ zone: "America/Chicago" });
    const zoneReads = configReads.mock.calls
      .map(([args]: any[]) => args)
      .filter((args: any) => args?.select?.timezone === true);
    expect(zoneReads).toHaveLength(1);
    expect(zoneReads[0].where).toEqual({ tenantId: "tenant-1" });
    for (const [args] of configReads.mock.calls)
      expect((args as any).where.tenantId).toBe("tenant-1");
  });

  it("T3b: a handed { show: false } is honoured, never re-read", async () => {
    const { props, findMany } = await render({
      config: ON,
      others: [{ total: 30 }],
      handed: { show: false },
    });
    expect(findMany).not.toHaveBeenCalled();
    expect("accountRows" in props).toBe(false);
  });

  it("T9: the walk-in customer gets no block and no read", async () => {
    const { props, findMany } = await render({
      config: ON,
      others: [{ total: 30 }],
      customer: { isWalkIn: true },
    });
    expect(findMany).not.toHaveBeenCalled();
    expect("accountRows" in props).toBe(false);
  });

  it("C7: the snapshot / PDF include selects isWalkIn, so a real model can carry the block", () => {
    expect(SEND_SNAPSHOT_INCLUDE.customer.select).toMatchObject({ isWalkIn: true });
  });

  it("W-3531: a print by someone with a ready-made access has no account block, its own file, and leaves the customer's alone", async () => {
    const paid = { amount: 20, status: "PAID", method: "CASH", paidAt: new Date(), id: "p1" };
    const invoice = { status: "PARTIAL", payments: [paid], pdfUrl: null, paidAt: new Date() };
    const print = (access?: "INVOICES_ONLY" | "INVOICES_AND_PAYMENTS") =>
      render({ config: ON, others: [{ total: 30 }], invoice, access });

    const everyone = await print();
    expect(everyone.props).toMatchObject({ totalPaid: 20, balanceDue: 30, hideAmountPaid: false });
    expect(everyone.uploads).toEqual(["invoice-pdfs/inv-1.pdf"]);
    expect(everyone.pointerWrites).toBe(1);

    const only = await print("INVOICES_ONLY");
    expect(only.props).toMatchObject({ total: 50, totalPaid: 0, payments: [], paidAt: null });
    expect(only.props).toMatchObject({ hideAmountPaid: true, hideBalanceDue: true });
    const both = await print("INVOICES_AND_PAYMENTS");
    expect(both.props).toMatchObject({ totalPaid: 20, balanceDue: 30, hideAmountPaid: false });
    expect(both.props.payments).toHaveLength(1);
    for (const [his, file] of [
      [only, "invoice-pdfs/inv-1-staff.pdf"],
      [both, "invoice-pdfs/inv-1-staff-pay.pdf"],
    ] as const) {
      expect(his.props).not.toHaveProperty("accountRows");
      expect(his.findMany).not.toHaveBeenCalled();
      expect([his.uploads, his.signed, his.pointerWrites]).toEqual([[file], [file], 0]);
    }
  });
});
