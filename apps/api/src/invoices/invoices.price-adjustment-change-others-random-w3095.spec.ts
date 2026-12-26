/**
 * W-3095 random check (lead): a bulk price change that saved on master must still find a way through, using the button
 * until it is done, and must change every invoice master changed that belongs to the business's day. "Master" is this
 * service with no time zone (range from UTC midnight) and no left-out ids (all or nothing, pinned by the W-3095 spec).
 * Fixed seed. `W3095_CASES=20000` runs it bigger.
 */
jest.mock("./invoice-pdf.service", () => ({ InvoicePdfService: class InvoicePdfService {} }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../common/msrp", () => ({ loadMsrpMap: jest.fn().mockResolvedValue(new Map()) }));
jest.mock("../common/tenant-time-zone", () => ({
  ...jest.requireActual("../common/tenant-time-zone"),
  tenantTimeZone: jest.fn(),
}));
jest.mock("./credit-exposure", () => ({
  ...jest.requireActual("./credit-exposure"),
  loadCreditExposure: jest.fn(),
}));
jest.mock("../tenant/impersonation-context", () => ({
  ...jest.requireActual("../tenant/impersonation-context"),
  currentRequestRole: () => "OPERATOR",
}));

import { Logger } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { InvoiceStatus } from "@prisma/client";
import { EntitlementsService } from "../billing/entitlements.service";
import { tenantTimeZone } from "../common/tenant-time-zone";
import { PolicyService } from "../policy/policy.service";
import { PrismaService } from "../prisma/prisma.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { loadCreditExposure } from "./credit-exposure";
import { InvoicesService } from "./invoices.service";
import { tenantCalendarDayStart } from "./paid-window-bounds";

const CASES = Number(process.env.W3095_CASES ?? 400);
const ZONES = [
  "America/Chicago",
  "America/New_York",
  "Pacific/Honolulu",
  "Australia/Sydney",
  "Asia/Kolkata",
  "Pacific/Kiritimati",
  null,
];
const DAY = 86_400_000;

const autoMock = () =>
  new Proxy({} as Record<string | symbol, jest.Mock>, {
    get: (t, k) =>
      k === "then" || typeof k === "symbol"
        ? undefined
        : (t[k] ??= jest.fn().mockResolvedValue(undefined)),
  });

/** mulberry32: a small seeded generator, so a failing case number reproduces. */
const rng = (seed: number) => () => {
  let t = (seed += 0x6d2b79f5);
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const monthAgo = (todayIso: string) => {
  const d = new Date(`${todayIso}T00:00:00.000Z`);
  d.setUTCMonth(d.getUTCMonth() - 1);
  return d.toISOString().slice(0, 10);
};
const dayIn = (at: Date, zone: string | null) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: zone ?? "UTC" }).format(at);

function makeCase(seed: number) {
  const r = rng(seed);
  const int = (n: number) => Math.floor(r() * n);
  const zone = ZONES[int(ZONES.length)]!;
  const now = new Date(Date.UTC(2026, int(12), 1 + int(27), int(24), int(60)));
  // half the runs keep the suggested date (a month back, from each side's own today), half type one
  const typed = r() < 0.5 ? null : dayIn(new Date(now.getTime() - int(10) * DAY), zone);
  const sinceMaster = typed ?? monthAgo(dayIn(now, null));
  const sinceHere = typed ?? monthAgo(dayIn(now, zone));
  const edge = Date.parse(`${sinceHere}T00:00:00Z`);
  const newPrice = [5, 20, 35, 50, 65, 80][int(6)]!;
  const count = 1 + int(8);
  const rows = Array.from({ length: count }, (_, i) => {
    const n = i + 1;
    const price = [10, 30, 50, 70][int(4)]!;
    const discount = r() < 0.1 ? 40 : 0;
    const subtotal = Math.max(0, price - discount);
    const paidAmount = r() < 0.3 ? Math.round(r() * subtotal * 100) / 100 : 0;
    // clustered round the day's edge: the evening before and the morning of it, plus a few well inside
    const createdAt = new Date(edge + (r() < 0.8 ? int(56) - 28 : int(24 * 9)) * 3_600_000);
    return {
      n,
      createdAt,
      price,
      discount,
      subtotal,
      paidAmount,
      orderId: r() < 0.25 ? `o${int(2)}` : null,
      draft: r() < 0.15,
      badTax: r() < 0.05,
    };
  }).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.n - b.n);
  return {
    zone,
    now,
    sinceMaster,
    sinceHere,
    newPrice,
    rows,
    source: rows[int(rows.length)]!.n,
    mode: r() < 0.7 ? "block" : r() < 0.5 ? "watch" : "off",
    room: int(12) * 10, // what is left under the limit
  };
}
type Case = ReturnType<typeof makeCase>;

describe("W-3095: every save master allowed still has a way through (random, seeded)", () => {
  let service: InvoicesService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let mode: string;

  beforeAll(async () => {
    delete process.env.PLAN_FLAG_ENFORCEMENT;
    prisma = createMockPrisma();
    const module = await Test.createTestingModule({ providers: [InvoicesService] })
      .useMocker((token) => {
        if (token === PrismaService) return prisma;
        if (token === EntitlementsService) return { hasFlag: jest.fn().mockResolvedValue(false) };
        if (token === PolicyService) return { resolve: jest.fn(async () => mode) };
        return autoMock();
      })
      .compile();
    service = module.get(InvoicesService);
    jest.spyOn(service as any, "recomputeOrderFromInvoices").mockResolvedValue(undefined);
    jest.spyOn(Logger.prototype, "warn").mockImplementation();
  });
  afterAll(() => jest.restoreAllMocks());

  /** One side of one case: press Apply; on this side, then the button for as long as it is offered. */
  async function save(c: Case, side: "master" | "here") {
    mode = c.mode;
    (tenantTimeZone as jest.Mock).mockResolvedValue(side === "master" ? null : c.zone);
    const since = side === "master" ? c.sinceMaster : c.sinceHere;
    const all = c.rows.map((row) => ({
      id: `inv-${row.n}`,
      invoiceNumber: `INV-${row.n}`,
      createdAt: row.createdAt,
      customerId: "cust-1",
      orderId: row.orderId,
      status: row.draft ? InvoiceStatus.DRAFT : InvoiceStatus.SENT,
      discount: 0,
      shippingFee: 0,
      subtotal: row.subtotal,
      taxAmount: row.badTax ? 3 : 0,
      total: row.subtotal + (row.badTax ? 3 : 0),
      internalNotes: null,
      dueDate: null,
      payments: row.paidAmount ? [{ status: "PAID", amount: row.paidAmount, method: "CASH" }] : [],
      items: [
        {
          id: `l${row.n}`,
          invoiceId: `inv-${row.n}`,
          productId: "p",
          description: "Widget",
          trackedCategoryId: null,
          trackedSubcategoryId: null,
          unitPrice: row.price,
          discount: row.discount,
          subtotal: row.subtotal,
          qty: 1,
          taxRate: 0,
          categoryTaxAmount: 0,
          boxes: null,
          pieces: null,
          unitsPerBox: null,
          unitLabel: null,
          promoFreeUnits: null,
          orderItemId: null,
        },
      ],
    }));
    const lines = new Map(all.map((i) => [i.id, i.items.map((l) => ({ ...l }))]));
    let added = 0; // committed raises count against the limit, as the real exposure would
    const changed = new Set<string>();
    (loadCreditExposure as jest.Mock).mockImplementation(async () => ({
      counted: 1000 - c.room + added,
      openAdvances: 0,
      excludedOrderPaid: 0,
      excludedOrderUnsettledOutstanding: 0,
    }));
    prisma.invoice.findUnique.mockImplementation(
      async ({ where }: any) => all.find((i) => i.id === where.id) ?? null,
    );
    prisma.invoice.findMany.mockImplementation(async ({ where }: any) =>
      where.orderId
        ? all.filter((i) => i.orderId === where.orderId)
        : all.filter((i) => i.createdAt >= where.createdAt.gte),
    );
    prisma.invoice.groupBy.mockResolvedValue([]);
    prisma.invoice.count.mockResolvedValue(1);
    prisma.order.findUnique.mockResolvedValue(null);
    prisma.customer.findFirst.mockResolvedValue({ isTaxExempt: false, creditLimit: 1000 });
    prisma.trackedCategory.findMany.mockResolvedValue([]);
    prisma.product.findMany.mockResolvedValue([]);
    prisma.invoice.update.mockImplementation(async ({ where, data }: any) => {
      const inv = all.find((i) => i.id === where.id)!;
      // an order's invoice too, also a draft: it is not judged, but its raise is owed once written
      if (inv.orderId || inv.status !== InvoiceStatus.DRAFT)
        added += Math.max(0, data.total - inv.total);
      changed.add(where.id);
      return {};
    });
    prisma.invoiceItem.update.mockImplementation(async ({ where, data }: any) => {
      for (const rows of lines.values())
        for (const row of rows) if (row.id === where.id) Object.assign(row, data);
      return {};
    });
    prisma.invoiceItem.updateMany.mockImplementation(async ({ where, data }: any) => {
      for (const row of lines.get(where.invoiceId) ?? [])
        if (!row.taxRate) Object.assign(row, data);
      return { count: 0 };
    });
    prisma.invoiceItem.findMany.mockImplementation(
      async ({ where }: any) => lines.get(where.invoiceId) ?? [],
    );
    let leaveOut: string[] | undefined;
    for (let press = 0; press <= c.rows.length + 1; press++) {
      try {
        await service.applyPriceAdjustment(`inv-${c.source}`, {
          items: [{ itemId: `l${c.source}`, newUnitPrice: c.newPrice }],
          scope: "ALL_CUSTOMER_SINCE",
          sinceDate: since,
          ...(leaveOut ? { leaveOutInvoiceIds: leaveOut } : {}),
        });
        return { saved: true, changed, presses: press, error: "" };
      } catch (e: any) {
        const body = e.getResponse?.();
        if (!body) throw e;
        if (changed.size > 0) return { saved: false, changed, presses: press, error: "partial" };
        // master had no button: all or nothing
        if (side === "master" || !(body.canChange > 0))
          return { saved: false, changed, presses: press, error: String(body.message) };
        leaveOut = body.cannotChange.map((x: any) => x.invoiceId);
      }
    }
    return { saved: false, changed, presses: -1, error: "button never finished" };
  }

  it(`${CASES} batches`, async () => {
    const seen = { masterSaved: 0, dayEmpty: 0, usedButton: 0, sourceKeptOverMaster: 0 };
    const stuck: string[] = [];
    const lost: string[] = [];
    for (let seed = 1; seed <= CASES; seed++) {
      const c = makeCase(seed);
      const source = c.rows.find((row) => row.n === c.source)!;
      // an unchanged price is refused before any of this ("No price was changed")
      if (source.price === c.newPrice) continue;
      const master = await save(c, "master");
      if (!master.saved) continue;
      seen.masterSaved++;
      const here = await save(c, "here");
      const start = tenantCalendarDayStart(`${c.sinceHere}T00:00:00.000Z`, c.zone);
      const belongs = c.rows.filter((row) => row.createdAt >= start).map((row) => `inv-${row.n}`);
      if (!here.saved) {
        if (belongs.length === 0) seen.dayEmpty++;
        else stuck.push(`seed ${seed}: ${here.error}`);
        continue;
      }
      if (here.presses > 0) seen.usedButton++;
      const missing = [...master.changed].filter(
        (id) => belongs.includes(id) && !here.changed.has(id),
      );
      if (missing.length === 0) continue;
      // The one case the order allows: the panel's own invoice, which master's range did not hold, is kept
      // under the credit limit ahead of one of them, because the source is left out last.
      const sourceWasOutside = !master.changed.has(`inv-${c.source}`);
      if (c.mode === "block" && sourceWasOutside && here.changed.has(`inv-${c.source}`))
        seen.sourceKeptOverMaster++;
      else lost.push(`seed ${seed}: ${missing.join(",")}`);
    }
    process.stdout.write(`W-3095 random: ${CASES} batches ${JSON.stringify(seen)}\n`);
    expect(stuck).toEqual([]);
    expect(lost).toEqual([]);
    expect(seen.masterSaved).toBeGreaterThan(CASES / 8);
    expect(seen.usedButton).toBeGreaterThan(0);
  }, 900_000);
});
