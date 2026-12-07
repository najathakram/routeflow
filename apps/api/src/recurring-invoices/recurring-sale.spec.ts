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
  const mod = await Test.createTestingModule({
    providers: [
      RecurringInvoicesService,
      { provide: EntitlementsService, useValue: {} },
      { provide: PrismaService, useValue: prisma },
      { provide: TenantContextService, useValue: {} },
      { provide: InvoicesService, useValue: {} },
      { provide: SellingRestrictionsService, useValue: {} },
      { provide: NotificationsService, useValue: {} },
      { provide: AuditService, useValue: {} },
      { provide: FeatureConfigService, useValue: featureConfig },
    ],
  }).compile();
  return { service: mod.get(RecurringInvoicesService), prisma, featureConfig };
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

  it("a template that can be carried takes stock, with no reason", () => {
    expect(recurringSaleShape(tpl(clean()), ctx())).toEqual({ takesStock: true, reasonCode: null });
  });

  // each case breaks ONLY its own reason; the line it names is 1-based, in the template's own order
  const BREAK: Record<
    (typeof RECURRING_SALE_REASON_VALUES)[number],
    () => [RecurringSaleTemplate, RecurringSaleContext]
  > = {
    LINE_DISCOUNT: () => [tpl([line(1), line(2, { discount: 1 })]), ctx()],
    DEPOSIT: () => [tpl(clean()), ctx({ depositPercent: 25 })],
    PARTIAL_BOX: () => [tpl([line(1, { qty: 1.3 }), line(2)]), ctx()], // 1.3 of a 12-pack is not whole pieces
    OWN_TAX_RATE: () => [tpl([line(1), line(2, { taxRate: 0.05 })]), ctx()],
    CUSTOM_WORDING: () => [tpl([line(1, { description: "Acme crate, weekly" }), line(2)]), ctx()],
    AUTO_SEND_OFF: () => [tpl(clean(), { autoSend: false }), ctx()],
  };
  const EXPECTED = {
    LINE_DISCOUNT: { line: 2 },
    DEPOSIT: {},
    PARTIAL_BOX: { line: 1, productId: "pA" },
    OWN_TAX_RATE: { line: 2 },
    CUSTOM_WORDING: { line: 1, productId: "pA" },
    AUTO_SEND_OFF: {},
  };

  it.each(RECURRING_SALE_REASON_VALUES)(
    "%s names itself (and its line) when it is the only thing in the way",
    (code) => {
      const [ri, c] = BREAK[code]();
      expect(recurringSaleShape(ri, c)).toEqual({
        takesStock: false,
        reasonCode: code,
        ...EXPECTED[code],
      });
    },
  );

  it("with every reason present the first rule wins; removing them one at a time walks down the order", () => {
    const codes = [...RECURRING_SALE_REASONS];
    for (let k = 0; k < codes.length; k++) {
      let ri = tpl(clean(), { autoSend: true });
      let c = ctx();
      // the reasons from k onward are all present on one template
      const items: any[] = clean();
      for (const code of codes.slice(k)) {
        if (code === "LINE_DISCOUNT") items[1] = { ...items[1], discount: 1 };
        if (code === "PARTIAL_BOX") items[0] = { ...items[0], qty: 1.3 };
        if (code === "OWN_TAX_RATE") items[1] = { ...items[1], taxRate: 0.05 };
        if (code === "CUSTOM_WORDING")
          items[0] = { ...items[0], description: "Acme crate, weekly" };
        if (code === "DEPOSIT") c = ctx({ depositPercent: 25 });
        if (code === "AUTO_SEND_OFF") ri = tpl(items, { autoSend: false });
      }
      ri = tpl(items, { autoSend: ri.autoSend });
      expect(recurringSaleShape(ri, c)?.reasonCode).toBe(codes[k]);
    }
  });

  it("the api list is the shared list, in the same order (the api never value-imports the package)", () => {
    expect([...RECURRING_SALE_REASONS]).toEqual([...RECURRING_SALE_REASON_VALUES]);
  });

  it("no product line: no shape, even with a discount or a deposit on the template", () => {
    const custom = line(1, { productId: null, description: "Delivery", discount: 3 });
    expect(recurringSaleShape(tpl([custom]), ctx({ depositPercent: 25 }))).toBeNull();
    expect(recurringSaleShape(tpl([]), ctx())).toBeNull();
  });

  it("only product lines are judged: a custom charge with a discount stays an invoice-only line", () => {
    const custom = line(2, { productId: null, description: "Delivery", discount: 3, taxRate: 0.5 });
    expect(recurringSaleShape(tpl([line(1), custom]), ctx())).toEqual({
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
