import { Prisma } from "@prisma/client";
import { billLineUnit } from "@routeflow/pricing";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { carryStoredIdentities } from "./bill-line-identity";

/**
 * W-2213 P2: a DRAFT bill line may switch between box (case) and piece; an edit never mints a lot;
 * a received line keeps its unit (409 BILL_LINE_UNIT_RECEIVED); a lot stays locked.
 */
const D = (n: number | string) => new Prisma.Decimal(n);

const stored = (over: Record<string, unknown> = {}) => ({
  id: "it-1",
  productId: "p-1",
  qty: D(10),
  unitCost: D(50),
  packSize: null as number | null,
  unitLabel: null as string | null,
  familyProductId: null,
  familyGroupId: null,
  description: "Soda",
  sku: null,
  lineTotal: null,
  qtyReceived: null as Prisma.Decimal | null,
  ...over,
});
const incoming = (over: Record<string, unknown> = {}) => ({
  id: "it-1",
  productId: "p-1",
  description: "Soda",
  qty: 10,
  unitCost: 50,
  ...over,
});
const carry = (s: ReturnType<typeof stored>, i: ReturnType<typeof incoming>) =>
  carryStoredIdentities([s], [i])[0];
const kindOf = (pack: number | null, label: string | null) =>
  billLineUnit({ packSize: pack, unitLabel: label }).kind;
const refusal = (fn: () => unknown) => {
  try {
    fn();
  } catch (e: any) {
    return { status: e.getStatus?.(), code: e.getResponse?.()?.code, message: e.message };
  }
  return null;
};

describe("a draft bill line switches its unit (W-2213 P2)", () => {
  it("a draft piece line switched to a box is a case, not a lot", () => {
    // The web echoes the stored label with the new pack: master keeps "Piece" and mints a lot.
    const out = carry(
      stored({ unitLabel: "Piece" }),
      incoming({ packSize: 5, unitLabel: undefined }),
    );
    expect(kindOf(5, out.unitLabel)).toBe("case");
    expect(out.unitLabel).toBeNull();
  });

  it("a draft box line switched to piece is stated", () => {
    const out = carry(stored({ packSize: 5 }), incoming({ packSize: null, unitLabel: "Piece" }));
    expect(out.unitLabel).toBe("Piece");
    expect(kindOf(null, out.unitLabel)).toBe("piece");
  });

  it("an unstated draft line may be stated as a piece", () => {
    // Master carries the stored (null) label because the factor is unchanged: it stays unstated.
    const out = carry(stored(), incoming({ unitLabel: "Piece" }));
    expect(kindOf(null, out.unitLabel)).toBe("piece");
  });

  it("an edit that names no unit keeps the stored one", () => {
    const out = carry(stored({ unitLabel: "Piece" }), incoming());
    expect(out.unitLabel).toBe("Piece");
  });

  it("an edit never mints a lot", () => {
    const r = refusal(() =>
      carry(stored({ unitLabel: "Piece" }), incoming({ packSize: 5, unitLabel: "Piece" })),
    );
    expect(r).toMatchObject({ status: 400, code: API_ERROR_CODES.BILL_LINE_LOT_ON_EDIT });
  });

  it("a received line's unit cannot change", () => {
    const received = stored({ packSize: 5, qtyReceived: D(4) });
    const r = refusal(() => carry(received, incoming({ packSize: null, unitLabel: "Piece" })));
    expect(r).toMatchObject({ status: 409, code: API_ERROR_CODES.BILL_LINE_UNIT_RECEIVED });
    // The same unit, and a price edit, still pass.
    expect(carry(received, incoming({ packSize: 5, unitCost: 55 })).unitLabel).toBeNull();
  });

  it("a lot stays locked", () => {
    const lot = stored({ packSize: 7, unitLabel: "7 Pieces", qty: D(1) });
    const r = refusal(() => carry(lot, incoming({ qty: 1, packSize: null, unitLabel: "Piece" })));
    expect(r).toMatchObject({ status: 409, code: API_ERROR_CODES.SPLIT_LINE_LOCKED });
    expect(carry(lot, incoming({ qty: 1, packSize: 7, unitCost: 8 })).unitLabel).toBe("7 Pieces");
  });
});
