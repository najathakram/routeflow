// `@LeaderCron` wraps every cron tick in a Postgres advisory lock; this spec never ticks, but the service module loads it.
jest.mock("../common/db-locks", () => ({
  withAdvisoryLock: async (_opts: unknown, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  }),
  LockTimeoutError: class extends Error {},
  LockUnavailableError: class extends Error {},
}));

import { Test } from "@nestjs/testing";
import { EntitlementsService } from "../billing/entitlements.service";
import { FeatureConfigService } from "../billing/feature-config.service";
import { AuditService } from "../audit/audit.service";
import { InvoicesService } from "../invoices/invoices.service";
import { NotificationsService } from "../notifications/notifications.service";
import { PrismaService } from "../prisma/prisma.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { RECURRING_SALE_REASON_VALUES } from "@routeflow/types";
import { isPartialBoxLine } from "./recurring-line-split";
import { RecurringInvoicesService } from "./recurring-invoices.service";
import {
  RECURRING_SALE_REASONS,
  recurringSaleShape,
  runRecurringSale,
  type RecurringSaleContext,
  type RecurringSaleTemplate,
  type SaleProductFacts,
} from "./recurring-sale";

/**
 * IF-1S.R PR 1 (dark): a template read carries `saleShape`, the answer to "could this template be run as a sale, and if
 * not, what is the first thing in the way". Nothing about the run changes; no screen reads it yet.
 */
const line = (n: number, over: Record<string, unknown> = {}) => ({
  id: `it-${n}`,
  description: n === 1 ? "Acme crate" : "Acme tray",
  productId: n === 1 ? "pA" : "pB",
  qty: 2,
  unitPrice: 5,
  discount: 0,
  taxRate: 0.0825,
  unitLabel: null,
  ...over,
});
const template = (items: unknown[], over: Record<string, unknown> = {}) => ({
  id: "ri-1",
  customerId: "c1",
  autoSend: true,
  discount: 0,
  shippingFee: 0,
  items,
  ...over,
});
const products = [
  {
    id: "pA",
    name: "Acme crate",
    variantName: null,
    parentProductId: null,
    parent: null,
    unitsPerBox: null,
  },
  {
    id: "pB",
    name: "Acme tray",
    variantName: null,
    parentProductId: null,
    parent: null,
    unitsPerBox: null,
  },
];

async function build(mode: string) {
  const prisma = createMockPrisma();
  prisma.customer.findMany.mockResolvedValue([
    { id: "c1", defaultDepositPercent: null, isTaxExempt: false },
  ]);
  prisma.product.findMany.mockResolvedValue(products);
  prisma.systemConfig.findFirst.mockImplementation(async (a: any) =>
    a.where.key === "settings.taxRate" ? { value: "8.25" } : null,
  );
  const featureConfig = { getEffectiveMode: jest.fn(async () => mode) };
  const invoices = { create: jest.fn(async () => ({ id: "inv-plain" })) };
  const mod = await Test.createTestingModule({
    providers: [
      RecurringInvoicesService,
      { provide: EntitlementsService, useValue: {} },
      { provide: PrismaService, useValue: prisma },
      { provide: TenantContextService, useValue: {} },
      { provide: InvoicesService, useValue: invoices },
      {
        provide: SellingRestrictionsService,
        useValue: { checkLinesSellable: async () => ({ outcome: "ALLOW", reasons: [] }) },
      },
      { provide: NotificationsService, useValue: {} },
      { provide: AuditService, useValue: {} },
      { provide: FeatureConfigService, useValue: featureConfig },
    ],
  }).compile();
  return { service: mod.get(RecurringInvoicesService), prisma, featureConfig, invoices };
}

describe("the template read of a recurring invoice carries its sale shape", () => {
  it("the template read of an invoice-led tenant carries its shape and first reason", async () => {
    const { service, prisma } = await build("on");
    const ri = template([line(1), line(2, { discount: 1 })]);
    prisma.recurringInvoice.findMany.mockResolvedValue([ri]);
    prisma.recurringInvoice.findUnique.mockResolvedValue(ri);
    const [row] = await service.findAll();
    expect(row.saleShape).toEqual({ takesStock: false, reasonCode: "LINE_DISCOUNT", line: 2 });
    const detail = await service.findOneWithShape("ri-1");
    expect(detail.saleShape).toEqual({ takesStock: false, reasonCode: "LINE_DISCOUNT", line: 2 });
  });

  it("a tenant that is not invoice-led gets no shape", async () => {
    const { service, prisma } = await build("off");
    const ri = template([line(1), line(2, { discount: 1 })]);
    prisma.recurringInvoice.findMany.mockResolvedValue([ri]);
    prisma.recurringInvoice.findUnique.mockResolvedValue(ri);
    const [row] = await service.findAll();
    expect(row.saleShape).toBeNull();
    expect((await service.findOneWithShape("ri-1")).saleShape).toBeNull();
    // no context read at all: the dark read costs a business without the switch nothing
    expect(prisma.customer.findMany).not.toHaveBeenCalled();
    expect(prisma.product.findMany).not.toHaveBeenCalled();
    expect(prisma.systemConfig.findFirst).not.toHaveBeenCalled();
  });
});

describe("runRecurringSale never bills a stock-taking template without the order engine", () => {
  it("throws before any write (the caller gives the cycle back), and a template that cannot be carried still returns null", async () => {
    const { prisma, featureConfig } = await build("on");
    prisma.tenantFeatureConfig.findUnique.mockResolvedValue({ mode: "on" });
    const deps = { prisma: prisma as any, featureConfig, logger: { warn: jest.fn() } as any };
    await expect(runRecurringSale(deps, template([line(1)]), new Date(0))).rejects.toThrow(
      "no order engine",
    );
    expect(prisma.order.create).not.toHaveBeenCalled();
    await expect(
      runRecurringSale(deps, template([line(1, { discount: 1 })]), new Date(0)),
    ).resolves.toBeNull();
  });
});

// W-2553: a failed or unknown read of the switch must never fall through to the plain path, which takes no stock
describe("runRecurringSale reads the switch strictly from the database", () => {
  const due = new Date("2026-12-01T00:00:00Z");
  const monthly = () =>
    template([line(1)], {
      autoSend: false,
      frequency: "MONTHLY",
      dayOfWeek: null,
      dayOfMonth: 1,
      nextRunAt: due,
    });

  it("a run that cannot read the switch, or reads a value it does not know, writes nothing and gives the cycle back", async () => {
    for (const read of [new Error("db down"), { mode: "invoices_only" }]) {
      const { service, prisma, invoices } = await build("off"); // the cached read answers "off" either way
      if (read instanceof Error) prisma.tenantFeatureConfig.findUnique.mockRejectedValue(read);
      else prisma.tenantFeatureConfig.findUnique.mockResolvedValue(read);
      prisma.recurringInvoice.updateMany.mockResolvedValue({ count: 1 });
      await expect((service as any).generateInvoiceFromTemplate(monthly())).rejects.toThrow(
        read instanceof Error ? "db down" : "invoices_only",
      );
      expect(invoices.create).not.toHaveBeenCalled();
      expect(prisma.order.create).not.toHaveBeenCalled();
      expect(prisma.recurringInvoice.updateMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ nextRunAt: due, lastRunStatus: "FAILED" }),
        }),
      );
    }
  });

  it("no row or off is today's plain path; on is a sale, whatever the cache still says", async () => {
    const { prisma, featureConfig } = await build("off");
    const deps = { prisma: prisma as any, featureConfig, logger: { warn: jest.fn() } as any };
    for (const row of [null, { mode: "off" }]) {
      prisma.tenantFeatureConfig.findUnique.mockResolvedValue(row);
      await expect(runRecurringSale(deps, template([line(1)]), new Date(0))).resolves.toBeNull();
    }
    prisma.tenantFeatureConfig.findUnique.mockResolvedValue({ mode: "on" });
    await expect(runRecurringSale(deps, template([line(1)]), new Date(0))).rejects.toThrow(
      "no order engine",
    );
  });
});

// W-3715: the sale may be saved and its answer lost; when the lookup after it cannot say, a second bill is worse than a gap.
describe("a run whose sale fails gives the period back only when no order is known to exist", () => {
  const due = new Date("2026-12-01T00:00:00Z");
  async function run(lookup: () => Promise<unknown>) {
    const { service, prisma, featureConfig } = await build("on");
    prisma.tenantFeatureConfig.findUnique.mockResolvedValue({ mode: "on" });
    prisma.recurringInvoice.updateMany.mockResolvedValue({ count: 1 });
    prisma.order.findFirst.mockImplementation(lookup as any);
    (service as any).orders = {
      prisma,
      featureConfig,
      createSale: jest.fn().mockRejectedValue(new Error("connection lost")),
    };
    const monthly = template([line(1)], {
      autoSend: true,
      frequency: "MONTHLY",
      dayOfWeek: null,
      dayOfMonth: 1,
      nextRunAt: due,
    });
    const out = await (service as any).generateInvoiceFromTemplate(monthly).then(
      () => "kept",
      (e: Error) => e.message,
    );
    const givenBack = prisma.recurringInvoice.updateMany.mock.calls.some(
      ([a]: any) => a.data.nextRunAt?.getTime() === due.getTime(),
    );
    const recorded = prisma.recurringInvoice.update.mock.calls.at(-1)?.[0].data.lastError;
    return { out, givenBack, recorded };
  }

  it("the lookup fails too: the period stays spent and the template says to look first", async () => {
    await expect(run(() => Promise.reject(new Error("connection lost")))).resolves.toEqual({
      out: "kept",
      givenBack: false,
      recorded: "RECURRING_SALE_UNCHECKED",
    });
  });

  it("the lookup finds no order: the period is given back, as before", async () => {
    await expect(run(async () => null)).resolves.toMatchObject({
      out: "connection lost",
      givenBack: true,
    });
  });

  it("the lookup finds the order: the period stays spent, as before", async () => {
    await expect(run(async () => ({ id: "ord-1", status: "DRAFT" }))).resolves.toEqual({
      out: "kept",
      givenBack: false,
      recorded: "RECURRING_SALE_DRAFT_KEPT",
    });
  });
});

describe("the batched context: one read per kind, the customer's own deposit rule", () => {
  it("reads customers, products and settings once for any number of templates, and folds each customer's deposit", async () => {
    const { service, prisma } = await build("on");
    prisma.customer.findMany.mockResolvedValue([
      { id: "c1", defaultDepositPercent: null, isTaxExempt: false }, // inherits the business default (none)
      { id: "c2", defaultDepositPercent: "10", isTaxExempt: false }, // its own deposit
      { id: "c3", defaultDepositPercent: "0", isTaxExempt: true }, // an explicit 0 is an opt-out
    ]);
    const rows = ["c1", "c2", "c3"].map((customerId, i) =>
      template([line(1), line(2)], { id: `ri-${i}`, customerId }),
    );
    prisma.recurringInvoice.findMany.mockResolvedValue(rows);
    const shapes = (await service.findAll()).map((r) => r.saleShape);
    expect(shapes).toEqual([
      { takesStock: true, reasonCode: null },
      { takesStock: false, reasonCode: "DEPOSIT" },
      { takesStock: true, reasonCode: null },
    ]);
    expect(prisma.customer.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.product.findMany).toHaveBeenCalledTimes(2); // the names, and the live packs
    expect(prisma.systemConfig.findFirst).toHaveBeenCalledTimes(2); // the deposit default and the tax rate
  });

  it("the business deposit default applies to a customer with no deposit of their own", async () => {
    const { service, prisma } = await build("on");
    prisma.systemConfig.findFirst.mockImplementation(async (a: any) =>
      a.where.key === "invoice.depositDefaultPercent" ? { value: "5" } : { value: "8.25" },
    );
    prisma.recurringInvoice.findMany.mockResolvedValue([template([line(1)])]);
    expect((await service.findAll())[0].saleShape).toEqual({
      takesStock: false,
      reasonCode: "DEPOSIT",
    });
  });

  it("a read with no product line reads nothing and carries no shape", async () => {
    const { service, prisma } = await build("on");
    prisma.recurringInvoice.findMany.mockResolvedValue([
      template([line(1, { productId: null, description: "Delivery" })]),
    ]);
    expect((await service.findAll())[0].saleShape).toBeNull();
    expect(prisma.customer.findMany).not.toHaveBeenCalled();
  });
});

describe("recurringSaleShape: the reasons, in rule 2 order", () => {
  const named = (id: string) => ({
    id,
    name: id === "pA" ? "Acme crate" : "Acme tray",
    variantName: null,
    parentProductId: null,
    parent: null,
  });
  const ctx = (over: Partial<RecurringSaleContext> = {}): RecurringSaleContext => ({
    depositPercent: null,
    taxRate: 0.0825,
    products: new Map([
      ["pA", named("pA")],
      ["pB", named("pB")],
    ]),
    packs: new Map([["pA", 12]]), // pA is sold in boxes of 12; pB is not boxed
    ...over,
  });
  const tpl = (items: any[], over: Partial<RecurringSaleTemplate> = {}): RecurringSaleTemplate => ({
    customerId: "c1",
    autoSend: true,
    items,
    ...over,
  });
  const clean = () => [line(1), line(2)];
  const NSF = line(3, {
    productId: null,
    description: "NSF fee — returned check #1042",
    taxRate: 0,
  });
  const withA = (a: SaleProductFacts) =>
    new Map<string, SaleProductFacts>([
      ["pA", a],
      ["pB", named("pB")],
    ]);

  it("a template that can be carried takes stock, with no reason", () => {
    expect(recurringSaleShape(tpl(clean()), ctx())).toEqual({ takesStock: true, reasonCode: null });
  });

  // each case breaks ONLY its own reason; the line it names is 1-based, in the template's own order
  const regulated = { ...named("pA"), trackedCategoryId: "tc1" };
  const archived = { ...named("pA"), isActive: false };
  const BREAK: Record<string, () => [RecurringSaleTemplate, RecurringSaleContext]> = {
    AUTO_SEND_OFF: () => [tpl(clean(), { autoSend: false }), ctx()],
    NSF_LINE: () => [tpl([...clean(), NSF]), ctx()],
    REGULATED_PRODUCT: () => [tpl(clean()), ctx({ products: withA(regulated) })],
    ARCHIVED_PRODUCT: () => [tpl(clean()), ctx({ products: withA(archived) })],
    LINE_DISCOUNT: () => [tpl([line(1), line(2, { discount: 1 })]), ctx()],
    OWN_TAX_RATE: () => [tpl([line(1), line(2, { taxRate: 0.05 })]), ctx()],
    CUSTOM_WORDING: () => [tpl([line(1, { description: "Acme crate, weekly" }), line(2)]), ctx()],
    UNIT_LINE: () => [tpl([line(1), line(2, { unitLabel: "each" })]), ctx()],
    DUPLICATE_PRODUCT: () => [
      tpl([line(1), line(2), line(3, { productId: "pA", description: "Acme crate" })]),
      ctx(),
    ],
    PARTIAL_BOX: () => [tpl([line(1, { qty: 1.3 }), line(2)]), ctx()], // 1.3 of a 12-pack is not whole pieces
    DEPOSIT: () => [tpl(clean()), ctx({ depositPercent: 25 })],
  };
  const EXPECTED = {
    AUTO_SEND_OFF: {},
    NSF_LINE: { line: 3 },
    REGULATED_PRODUCT: { line: 1, productId: "pA" },
    ARCHIVED_PRODUCT: { line: 1, productId: "pA" },
    LINE_DISCOUNT: { line: 2 },
    OWN_TAX_RATE: { line: 2 },
    CUSTOM_WORDING: { line: 1, productId: "pA" },
    UNIT_LINE: { line: 2 },
    DUPLICATE_PRODUCT: { line: 3, productId: "pA" },
    PARTIAL_BOX: { line: 1, productId: "pA" },
    DEPOSIT: {},
  };
  // the record's evaluation order (rule 2): a, b, c, d, e, f, g; the first failing row is the reason
  const RULED_ORDER = [
    "AUTO_SEND_OFF",
    "NSF_LINE",
    "REGULATED_PRODUCT",
    "ARCHIVED_PRODUCT",
    "LINE_DISCOUNT",
    "OWN_TAX_RATE",
    "CUSTOM_WORDING",
    "UNIT_LINE",
    "DUPLICATE_PRODUCT",
    "PARTIAL_BOX",
    "DEPOSIT",
  ];

  it("the shared list and the api list are the ruled order", () => {
    expect([...RECURRING_SALE_REASON_VALUES]).toEqual(RULED_ORDER);
    expect([...RECURRING_SALE_REASONS]).toEqual(RULED_ORDER);
  });

  it.each(RULED_ORDER)(
    "%s names itself (and its line) when it is the only thing in the way",
    (code) => {
      const [ri, c] = BREAK[code]();
      expect(recurringSaleShape(ri, c)).toEqual({
        takesStock: false,
        reasonCode: code,
        ...EXPECTED[code as keyof typeof EXPECTED],
      });
    },
  );

  it("with every reason present the first rule wins; removing them one at a time walks down the order", () => {
    for (let k = 0; k < RULED_ORDER.length; k++) {
      // the reasons from k onward are all present on one template: each BREAK case's own change, layered
      const items: any[] = [line(1), line(2), line(3, { productId: null, description: "Setup" })];
      let c = ctx();
      let autoSend = true;
      for (const code of RULED_ORDER.slice(k)) {
        if (code === "AUTO_SEND_OFF") autoSend = false;
        if (code === "NSF_LINE") items[2] = { ...NSF };
        if (code === "REGULATED_PRODUCT")
          c = { ...c, products: new Map(c.products).set("pA", regulated) };
        if (code === "ARCHIVED_PRODUCT")
          // pB, so it layers on the regulated pA
          c = {
            ...c,
            products: new Map(c.products).set("pB", { ...named("pB"), isActive: false }),
          };
        if (code === "LINE_DISCOUNT") items[1] = { ...items[1], discount: 1 };
        if (code === "OWN_TAX_RATE") items[1] = { ...items[1], taxRate: 0.05 };
        if (code === "CUSTOM_WORDING")
          items[0] = { ...items[0], description: "Acme crate, weekly" };
        if (code === "UNIT_LINE") items[1] = { ...items[1], unitLabel: "each" };
        if (code === "DUPLICATE_PRODUCT")
          items.push(line(4, { productId: "pA", description: "Acme crate" }));
        if (code === "PARTIAL_BOX") items[0] = { ...items[0], qty: 1.3 };
        if (code === "DEPOSIT") c = { ...c, depositPercent: 25 };
      }
      expect(recurringSaleShape(tpl(items, { autoSend }), c)?.reasonCode).toBe(RULED_ORDER[k]);
    }
  });

  it("no product line: no shape, even with a discount or a deposit on the template", () => {
    const custom = line(1, { productId: null, description: "Delivery", discount: 3 });
    expect(recurringSaleShape(tpl([custom]), ctx({ depositPercent: 25 }))).toBeNull();
    expect(recurringSaleShape(tpl([]), ctx())).toBeNull();
  });

  it("rule 2c holds on every line: a custom line with its own tax rate or a discount runs today's path", () => {
    const custom = (over: Record<string, unknown>) =>
      line(2, { productId: null, description: "Delivery charge", ...over });
    // a 0% delivery line on an 8.25% tenant: the sale would bill it at the tenant rate
    expect(recurringSaleShape(tpl([line(1), custom({ taxRate: 0 })]), ctx())).toEqual({
      takesStock: false,
      reasonCode: "OWN_TAX_RATE",
      line: 2,
    });
    // a discounted custom line: the sale would drop the discount
    expect(recurringSaleShape(tpl([line(1), custom({ discount: 2 })]), ctx())).toEqual({
      takesStock: false,
      reasonCode: "LINE_DISCOUNT",
      line: 2,
    });
    // the wording is judged on product lines only: a custom line at the tenant rate with no discount is carried
    expect(recurringSaleShape(tpl([line(1), custom({})]), ctx())).toEqual({
      takesStock: true,
      reasonCode: null,
    });
  });

  it("an exempt customer is billed no tax, so the line's rate is no reason (taxRate null)", () => {
    const ri = tpl([line(1, { taxRate: 0.05 }), line(2)]);
    expect(recurringSaleShape(ri, ctx({ taxRate: null }))?.takesStock).toBe(true);
    expect(recurringSaleShape(ri, ctx())?.reasonCode).toBe("OWN_TAX_RATE");
  });

  it("a family variant's wording is the composed name an order line prints", () => {
    const variant = {
      id: "pB",
      name: "Classic",
      variantName: "Classic",
      parentProductId: "p0",
      parent: { name: "Acme" },
    };
    const c = ctx({
      products: new Map<string, SaleProductFacts>([
        ["pA", named("pA")],
        ["pB", variant],
      ]),
    });
    expect(
      recurringSaleShape(tpl([line(1), line(2, { description: "Acme - Classic" })]), c)?.takesStock,
    ).toBe(true);
    expect(
      recurringSaleShape(tpl([line(1), line(2, { description: "Classic" })]), c)?.reasonCode,
    ).toBe("CUSTOM_WORDING");
  });

  it("isPartialBoxLine is the run's own warning test: boxed, a quantity that is not whole pieces", () => {
    const l = { productId: "pA", qty: 1.3, unitLabel: null };
    expect(isPartialBoxLine(l, 12)).toBe(true);
    expect(isPartialBoxLine({ ...l, qty: 1.5 }, 12)).toBe(false); // 18 whole pieces
    expect(isPartialBoxLine(l, null)).toBe(false); // not a boxed product
    expect(isPartialBoxLine({ ...l, unitLabel: "each" }, 12)).toBe(false); // a selling-unit line
    expect(isPartialBoxLine({ ...l, productId: null }, 12)).toBe(false);
  });
});
