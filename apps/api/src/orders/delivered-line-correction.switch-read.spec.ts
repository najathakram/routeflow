/**
 * W-2574: a line save must never treat a failed switch read as "off" (the invoice would be left behind the order).
 * The cached read answers "off" when it fails, so the engine confirms an "off" from the database before it writes.
 */
import { deliveredLineEdit } from "./delivered-line-correction";

const UNREADABLE = { status: 503, response: { code: "INVOICE_SWITCH_UNREADABLE" } };

function build(opts: { cached?: string; row?: string | null | Error }) {
  const findUnique = jest.fn(async () => {
    if (opts.row instanceof Error) throw opts.row;
    return opts.row == null ? null : { mode: opts.row };
  });
  const resync = jest.fn().mockResolvedValue([{ id: "inv-1" }]);
  const tx = {
    orderItem: { count: jest.fn().mockResolvedValue(1) },
    invoice: { findMany: jest.fn().mockResolvedValue([{ invoiceNumber: "INV-1" }]) },
  };
  const dl = deliveredLineEdit({
    deps: {
      featureConfig: { getEffectiveMode: async () => opts.cached ?? "off" },
      prisma: { forTenant: () => ({}) },
      invoicesService: { resyncOrderInvoicesForEdit: resync },
    } as any,
    order: { id: "o1", status: "DELIVERED", lineItems: [] } as any,
    dto: { items: [] },
    user: { role: "TENANT_ADMIN", sub: "u1" },
    isDiffPayload: true,
    prisma: {
      forTenant: () => ({}),
      getTenantId: () => "t1",
      tenantFeatureConfig: { findUnique },
    } as any,
  });
  return { dl, tx, resync, findUnique };
}

describe("W-2574: an uncorrected line save with the invoice switch", () => {
  it("cached off and a failed database read: refused before the transaction and inside it", async () => {
    const { dl, tx, resync } = build({ row: new Error("db down") });
    await expect(dl.assertPre()).rejects.toMatchObject(UNREADABLE);
    await expect(dl.restateInvoices(tx, undefined)).rejects.toMatchObject(UNREADABLE);
    expect(resync).not.toHaveBeenCalled();
  });

  it("an unknown stored value refuses too", async () => {
    const { dl } = build({ row: "On" });
    await expect(dl.assertPre()).rejects.toMatchObject(UNREADABLE);
  });

  it.each([
    ["no row", null],
    ["off", "off"],
  ])("%s: the save passes and restates nothing", async (_n, row) => {
    const { dl, tx, resync, findUnique } = build({ row });
    await dl.assertPre();
    await dl.restateInvoices(tx, undefined);
    expect(resync).not.toHaveBeenCalled();
    expect(findUnique).toHaveBeenCalledTimes(1); // one extra read per save
  });

  it("stored on while the cached read said off: the invoice is restated", async () => {
    const { dl, tx, resync } = build({ row: "on" });
    await dl.assertPre();
    await dl.restateInvoices(tx, undefined);
    expect(resync).toHaveBeenCalledTimes(1);
  });

  it("cached on: restated with no extra read", async () => {
    const { dl, tx, resync, findUnique } = build({ cached: "on", row: new Error("unused") });
    await dl.assertPre();
    await dl.restateInvoices(tx, undefined);
    expect(resync).toHaveBeenCalledTimes(1);
    expect(findUnique).not.toHaveBeenCalled();
  });
});
