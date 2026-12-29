/**
 * B1458 (W-1447 PR-A, R-404 MAJOR 1): the credit-line headroom replays a refunded return's BILLED part only. A truck return of
 * 3 pieces, 2 of them never billed (frozen `neverBilledQty`), took line value for 1 piece; the line (10 billed at $5) must still
 * have room for a credit note on the other 9 billed pieces ($45). Both replay terms read the billed part: the cash refund
 * (`externalRefundReturned`, SA-727) and the itemless refund lump (`returnedOf`, the legacy / 2+-invoice term).
 */
import { lineTakeRefusal, loadLineCredits, type HeadroomLine } from "./line-credit-headroom";

const LINE: HeadroomLine = { id: "a", productId: "pa", subtotal: 50, qty: 10 };
const MIXED_TRUCK_RETURN = { productId: "pa", qty: 3, neverBilledQty: 2 };

/** A client whose `return.findMany` answers the legacy (credit-note-linked) or the external-refund query. */
function db({ legacy = [], external = [] }: { legacy?: unknown[]; external?: unknown[] }) {
  return {
    creditNoteItem: { findMany: jest.fn().mockResolvedValue([]) },
    creditNote: {
      findFirst: async () => null,
      findMany: jest.fn().mockResolvedValue(legacy.length > 0 ? [{ id: "cn-lump" }] : []),
    },
    invoice: {
      findFirst: jest.fn().mockResolvedValue({ orderId: "o1" }),
      count: jest.fn().mockResolvedValue(1),
    },
    return: {
      findMany: jest.fn(async (args: any) => {
        if (args?.where?.refundMethod === "EXTERNAL_REFUND") return external;
        if (args?.where?.creditNoteId?.in) return legacy;
        return [];
      }),
    },
  };
}

describe("B1458 the headroom replay counts a refunded return's billed part only (R-404 MAJOR 1)", () => {
  it("a cash refund of a mixed truck return (3 returned, 2 never billed) counts 1 piece; a $45 credit note on the 9 billed pieces fits", async () => {
    const d = db({
      external: [{ orderId: "o1", refundMethod: "EXTERNAL_REFUND", items: [MIXED_TRUCK_RETURN] }],
    });
    const credited = await loadLineCredits(d, "inv", [LINE]);
    expect(credited.get("a")).toMatchObject({ qty: 1, amount: 5 }); // master's replay: qty 3, $15
    expect(lineTakeRefusal(LINE, credited, { qty: 9, amount: 45 })).toBeNull(); // master: refused (room 7)
  });

  it("an itemless refund lump of the same return counts 1 piece; the $45 credit note fits", async () => {
    const d = db({ legacy: [{ items: [MIXED_TRUCK_RETURN] }] });
    const credited = await loadLineCredits(d, "inv", [LINE]);
    expect(credited.get("a")).toMatchObject({ qty: 1, amount: 5 }); // master's replay: qty 3, $15
    expect(lineTakeRefusal(LINE, credited, { qty: 9, amount: 45 })).toBeNull();
  });

  it("the queries ask for neverBilledQty on both terms (so a real database returns it)", async () => {
    const d = db({ legacy: [{ items: [MIXED_TRUCK_RETURN] }], external: [] });
    await loadLineCredits(d, "inv", [LINE]);
    for (const [args] of d.return.findMany.mock.calls) {
      const { select } = args as any;
      if (!select.items && select.creditNoteId) continue; // ids only (`typedMemoOn`), nothing is replayed from it
      const items = select.items?.select;
      expect(items).toMatchObject({ qty: true, neverBilledQty: true });
    }
  });

  it("a fully billed return (null split) still counts in full, as before", async () => {
    const d = db({
      external: [
        { orderId: "o1", refundMethod: "EXTERNAL_REFUND", items: [{ productId: "pa", qty: 3 }] },
      ],
    });
    const credited = await loadLineCredits(d, "inv", [LINE]);
    expect(credited.get("a")).toMatchObject({ qty: 3, amount: 15 });
    expect(lineTakeRefusal(LINE, credited, { qty: 9, amount: 45 })).not.toBeNull();
  });
});
