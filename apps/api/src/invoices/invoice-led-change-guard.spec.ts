import { FeatureConfigService } from "../billing/feature-config.service";
import { invoiceLedOpenWork } from "./invoice-led-change-guard";

const KEY = "invoice_edit_moves_stock";

/** A writer with real checks over a fake database: `stored` is the row, the counts are what is open. */
function world(opts: { stored?: string | null; orders?: number; repeating?: number } = {}) {
  const prisma = {
    tenant: { findUnique: jest.fn().mockResolvedValue({ id: "t-1" }) },
    tenantFeatureConfig: {
      findUnique: jest.fn().mockResolvedValue(opts.stored ? { mode: opts.stored } : null),
      upsert: jest.fn().mockResolvedValue({}),
      create: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    order: { count: jest.fn().mockResolvedValue(opts.orders ?? 0) },
    recurringInvoice: { count: jest.fn().mockResolvedValue(opts.repeating ?? 0) },
    return: { count: jest.fn().mockResolvedValue(0) },
    // W-3162: the switch writes its two rows and the audit row in one transaction
    auditLog: { create: jest.fn().mockResolvedValue({}) },
    $executeRaw: jest.fn().mockResolvedValue(0),
    $transaction: jest.fn((fn: (tx: unknown) => unknown): unknown => fn(prisma)),
  };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const store = { invalidate: jest.fn() };
  const service = new FeatureConfigService(
    prisma as never,
    store as never,
    audit as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const set = (mode: string, acknowledged?: boolean, expected?: string | null) =>
    service.set("t-1", KEY, mode, "r", "admin-1", expected, acknowledged);
  return { prisma, audit, service, set };
}

describe("the check before the invoice switch (W-2589)", () => {
  it("Off to On with 2 open orders and 1 repeating invoice returns both counts", async () => {
    const w = world({ orders: 2, repeating: 1 });
    await expect(w.set("on")).rejects.toMatchObject({
      status: 409,
      response: {
        code: "INVOICE_SWITCH_OPEN_WORK",
        key: KEY,
        mode: "on",
        openOrders: 2,
        repeatingInvoices: 1,
        waitingReturns: 0,
      },
    });
    expect(w.prisma.tenantFeatureConfig.upsert).not.toHaveBeenCalled();
    expect(w.prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it("counts this business's open orders and its active repeating invoices with a product line", async () => {
    const w = world();
    await w.set("on");
    expect(w.prisma.order.count).toHaveBeenCalledWith({
      where: {
        tenantId: "t-1",
        status: { in: ["PENDING", "CONFIRMED", "OUT_FOR_DELIVERY", "PARTIALLY_DELIVERED"] },
      },
    });
    expect(w.prisma.recurringInvoice.count).toHaveBeenCalledWith({
      where: { tenantId: "t-1", isActive: true, items: { some: { productId: { not: null } } } },
    });
  });

  it("saves once acknowledged, and the audit row holds the counts and the flag", async () => {
    const w = world({ orders: 2, repeating: 1 });
    await w.set("on", true);
    expect(w.prisma.tenantFeatureConfig.upsert).toHaveBeenCalledTimes(2);
    expect(w.prisma.auditLog.create.mock.calls[0][0].data.meta).toMatchObject({
      key: KEY,
      mode: "on",
      reason: "r",
      openOrders: 2,
      repeatingInvoices: 1,
      acknowledged: true,
    });
  });

  it("nothing open saves at once", async () => {
    const w = world();
    await w.set("on");
    expect(w.prisma.tenantFeatureConfig.upsert).toHaveBeenCalledTimes(2);
  });

  it("to Off is never refused, by a save or by clearing the choice", async () => {
    const w = world({ stored: "on", orders: 2, repeating: 1 });
    await w.set("off");
    await w.service.clear("t-1", KEY, "r", "admin-1");
    expect(w.prisma.tenantFeatureConfig.upsert).toHaveBeenCalledTimes(2);
    expect(w.prisma.tenantFeatureConfig.deleteMany.mock.calls).toEqual(
      ["invoice_edit_before_delivery", KEY].map((featureKey) => [
        { where: { tenantId: "t-1", featureKey } },
      ]),
    );
    expect(w.prisma.order.count).not.toHaveBeenCalled();
  });

  it("another switch makes no extra query", async () => {
    const w = world({ orders: 2 });
    await w.service.set("t-1", "mixed_packs", "on", "r", "admin-1");
    await w.service.previewMode("t-1", "mixed_packs", "off");
    expect(w.prisma.order.count).not.toHaveBeenCalled();
    expect(w.prisma.recurringInvoice.count).not.toHaveBeenCalled();
  });

  it("a count that cannot be read fails the save; it is never read as zero", async () => {
    const w = world();
    w.prisma.recurringInvoice.count.mockRejectedValue(new Error("db down"));
    await expect(w.set("on", true)).rejects.toThrow("db down");
    expect(w.prisma.tenantFeatureConfig.upsert).not.toHaveBeenCalled();
  });

  it("a value changed meanwhile still wins over the counts", async () => {
    const w = world({ stored: "off", orders: 2 });
    await expect(w.set("on", undefined, null)).rejects.toMatchObject({
      response: { code: "FEATURE_INPUTS_CHANGED", cause: "CHANGED" },
    });
    expect(w.prisma.tenantFeatureConfig.create).not.toHaveBeenCalled();
  });

  it("the preview returns both counts, also for turning off, and writes nothing", async () => {
    const on = world({ orders: 2, repeating: 1 });
    await expect(on.service.previewMode("t-1", KEY, "on")).resolves.toMatchObject({
      openOrders: 2,
      repeatingInvoices: 1,
    });
    const off = world({ stored: "on", orders: 2, repeating: 1 });
    await expect(off.service.previewMode("t-1", KEY, "off")).resolves.toMatchObject({
      openOrders: 2,
      repeatingInvoices: 1,
    });
    for (const w of [on, off]) {
      expect(w.prisma.tenantFeatureConfig.upsert).not.toHaveBeenCalled();
      expect(w.prisma.auditLog.create).not.toHaveBeenCalled();
    }
  });

  // "Invoices only" is not offered yet (R7a adds the value); the count already answers for it.
  it("On to Invoices only with 2 open orders returns the count", async () => {
    const w = world({ orders: 2, repeating: 1 });
    await expect(invoiceLedOpenWork(w.prisma, "t-1", "on", "invoices_only")).resolves.toEqual({
      openOrders: 2,
      repeatingInvoices: 0,
    });
    expect(w.prisma.recurringInvoice.count).not.toHaveBeenCalled();
  });
});
