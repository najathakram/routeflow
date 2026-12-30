import { priceEditAllowedFor } from "../auth/permissions/price-edit";
import { loadOverride, priceInvoiceLine } from "./invoice-line-override";
import { movedLines } from "./moved-prices";

jest.mock("../auth/permissions/price-edit", () => ({ priceEditAllowedFor: jest.fn() }));

/**
 * SA-1034 rule 6: `loadOverride` takes the invoice source from `create()` / the edit, never from its own default.
 * A "request" asks the one capability helper; a "template-run" re-sends an authored price and carries the
 * capability with no read (so a "Run now" by an operator without price rights still bills).
 */
describe("loadOverride source (SA-1034 rule 6)", () => {
  const db = {
    customer: { findFirst: jest.fn().mockResolvedValue({ pricingTier: 1 }) },
    customerPrice: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const prisma = { forTenant: () => db, getTenantId: () => "t1" } as never;
  const dto = { customerId: "c1", items: [{ productId: "p1" }] };
  const operator = { sub: "u1", role: "OPERATOR", tenantId: "t1" };
  const load = (source: "request" | "template-run") =>
    loadOverride(prisma, dto, new Map() as never, operator, source);
  const allowedFor = priceEditAllowedFor as jest.Mock;

  beforeEach(() => allowedFor.mockReset());

  it("a request carries the helper's answer, read for this actor and site", async () => {
    allowedFor.mockResolvedValue(false);
    expect((await load("request"))?.priceEditAllowed).toBe(false);
    expect(allowedFor).toHaveBeenCalledTimes(1);
    expect(allowedFor.mock.calls[0][2]).toBe("InvoicesService.loadOverride");
    allowedFor.mockResolvedValue(true);
    expect((await load("request"))?.priceEditAllowed).toBe(true);
  });

  it("a template run carries the capability with no read, even for an operator whose rights are off", async () => {
    allowedFor.mockResolvedValue(false);
    expect((await load("template-run"))?.priceEditAllowed).toBe(true);
    expect(allowedFor).not.toHaveBeenCalled();
  });

  describe("W-3621: a price put back to what it was before the customer changed", () => {
    const row = { id: "l1", productId: "p1", unitLabel: null, unitsPerBox: null };
    const was = { ...row, unitPrice: 18, priceType: "SPECIAL", originalPrice: 20 };
    const product = { id: "p1", name: "Cola", unit: "Piece", pricePerUnit: 20 };
    const save = async (
      item: { unitPrice: number; overrideReason?: string },
      before: object = was,
      right = true,
    ) => {
      allowedFor.mockResolvedValue(right);
      const findFirst = jest
        .fn()
        .mockResolvedValue({ meta: { extra: { lines: movedLines([before]) } } });
      const forTenant = () => ({ ...db, auditLog: { findFirst } });
      const withMoves = { forTenant, getTenantId: () => "t1" } as never;
      const inv = { ...dto, id: "i1", tenantId: "t1" };
      const ctx = await loadOverride(withMoves, inv, new Map() as never, operator, "request");
      expect(findFirst.mock.calls[0][0].where).toMatchObject({ tenantId: "t1", entityId: "i1" });
      const held = { ...row, unitPrice: 20, priceType: "STANDARD" };
      return priceInvoiceLine({ ctx: ctx!, item, product, unitLabel: null, held }).stamp;
    };

    it("is that kind of price again, with its list price", async () => {
      expect(await save({ unitPrice: 18 })).toEqual({
        priceType: "SPECIAL",
        originalPrice: 20,
        overrideReason: null,
        overriddenBy: null,
      });
    });

    it.each([
      ["another price", { unitPrice: 17 }, was],
      ["the same price with a reason", { unitPrice: 18, overrideReason: "deal" }, was],
      [
        "a price that was a discount then too",
        { unitPrice: 18 },
        { ...was, priceType: "DISCOUNTED" },
      ],
      [
        "a move from before the kind was written down",
        { unitPrice: 18 },
        { ...row, unitPrice: 18 },
      ],
      ["the price of a box of another size", { unitPrice: 18 }, { ...was, unitsPerBox: 24 }],
      ["the price of another unit", { unitPrice: 18 }, { ...was, unitLabel: "Case" }],
    ])("%s is a discount, as before", async (_name, item, before) => {
      expect(await save(item, before)).toMatchObject({
        priceType: "DISCOUNTED",
        overriddenBy: "u1",
      });
    });

    it("without the price right it is refused, as before", async () => {
      await expect(save({ unitPrice: 18 }, was, false)).rejects.toMatchObject({ status: 403 });
    });
  });

  it("no actor is no context in either source (internal callers are not judged)", async () => {
    expect(
      await loadOverride(prisma, dto, new Map() as never, undefined, "template-run"),
    ).toBeUndefined();
    expect(
      await loadOverride(prisma, dto, new Map() as never, undefined, "request"),
    ).toBeUndefined();
  });
});
