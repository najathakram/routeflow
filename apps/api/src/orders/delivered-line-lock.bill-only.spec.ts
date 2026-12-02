import { BadRequestException, ConflictException } from "@nestjs/common";
import {
  assertBillOnlyShape,
  assertDeliveredFiguresKnown,
  assertDeliveredLinesUntouched,
  assertQtyNotBelowDelivered,
  billOnlyHonoured,
  reduceDeliveredLineEntries,
  type DeliveredModes,
} from "./delivered-line-lock";
import type { LineEditDecision } from "./delivered-line-edit-mode";

/** IF-1S PR 2: the "kept" (`billOnly`) answer in the pure guards. The real-path proof is invoice-led-edit.db.spec.ts. */
const CORRECT: LineEditDecision = { mode: "CORRECT", basis: "OFFICE" };
const BILL_ONLY: LineEditDecision = { mode: "BILL_ONLY" };
const LOCKED: LineEditDecision = { mode: "LOCKED", reason: "RETURN" };
const held = [{ id: "L1", productId: "P1", qty: 10, deliveredQty: 10, unitPrice: 5 }];
const modesOf = (d: LineEditDecision): DeliveredModes => new Map([["L1", d]]);
const admin = { role: "TENANT_ADMIN" };

describe("IF-1S PR 2: billOnly in the delivered-line guards", () => {
  it("the shape: kept with came back, with deliveredTo or with a substitution is a 400", () => {
    for (const bad of [
      { id: "L1", qty: 8, billOnly: true as const, correctDelivered: true as const },
      { id: "L1", action: "CANCEL" as const, billOnly: true as const, deliveredTo: 0 },
      { id: "L1", billOnly: true as const, substituteProductId: "P2" },
    ])
      expect(() => assertBillOnlyShape([bad])).toThrow(BadRequestException);
    expect(() => assertBillOnlyShape([{ id: "L1", qty: 8, billOnly: true }])).not.toThrow();
  });

  it("honoured only on an invoice-led sale, on a CORRECT or BILL_ONLY line", () => {
    const e = { id: "L1", qty: 8, billOnly: true as const };
    expect(billOnlyHonoured(e, CORRECT, true)).toBe(true);
    expect(billOnlyHonoured(e, BILL_ONLY, true)).toBe(true);
    expect(billOnlyHonoured(e, CORRECT, false)).toBe(false); // switch off: master
    expect(billOnlyHonoured(e, LOCKED, true)).toBe(false);
    expect(billOnlyHonoured(e, { mode: "EDIT" }, true)).toBe(false);
  });

  it("a kept cut and a kept take-off pass the guard on a CORRECT line; with neither mark the cut is master's 409", () => {
    const run =
      (items: any[], led = true) =>
      () =>
        assertDeliveredLinesUntouched(
          { status: "DELIVERED" },
          held,
          { items },
          admin,
          true,
          modesOf(CORRECT),
          led,
        );
    expect(run([{ id: "L1", qty: 8, billOnly: true }])).not.toThrow();
    expect(run([{ id: "L1", action: "CANCEL", billOnly: true }])).not.toThrow();
    expect(run([{ id: "L1", qty: 8 }])).toThrow(ConflictException);
    expect(run([{ id: "L1", action: "CANCEL", billOnly: true }], false)).toThrow(ConflictException);
  });

  it("a kept take-off passes on a BILL_ONLY line; a came-back cut there is refused by the floor, never restocked", () => {
    const items = [{ id: "L1", action: "CANCEL" as const, billOnly: true as const }];
    expect(() =>
      assertDeliveredLinesUntouched(
        { status: "DELIVERED" },
        held,
        { items },
        { role: "OPERATOR" },
        true,
        modesOf(BILL_ONLY),
        true,
      ),
    ).not.toThrow();
    expect(() => assertQtyNotBelowDelivered(10, 10, 8, BILL_ONLY, false)).toThrow(
      ConflictException,
    );
    expect(() => assertQtyNotBelowDelivered(10, 10, 8, BILL_ONLY, true)).not.toThrow();
    expect(() => assertQtyNotBelowDelivered(10, 10, 8, { mode: "EDIT" }, true)).toThrow(
      ConflictException,
    );
  });

  it("reduce: an honoured kept take-off becomes a live cut to 0; an unhonoured mark is dropped", () => {
    const take = [{ id: "L1", action: "CANCEL" as const, billOnly: true as const, boxes: 1 }];
    expect(
      reduceDeliveredLineEntries({ status: "DELIVERED" }, held, take, modesOf(CORRECT), true),
    ).toEqual([{ id: "L1", qty: 0, billOnly: true }]);
    expect(
      reduceDeliveredLineEntries({ status: "DELIVERED" }, held, take, modesOf(BILL_ONLY), true),
    ).toEqual([{ id: "L1", qty: 0, billOnly: true }]);
    const off = reduceDeliveredLineEntries(
      { status: "DELIVERED" },
      held,
      take,
      modesOf(CORRECT),
      false,
    );
    expect(off?.[0]).not.toHaveProperty("billOnly");
    expect(off?.[0]).toMatchObject({ action: "CANCEL" });
    const untouched = [{ id: "L9", qty: 3, billOnly: true as const }]; // not a delivered line: the mark is dropped
    expect(
      reduceDeliveredLineEntries({ status: "DELIVERED" }, held, untouched, modesOf(CORRECT), true),
    ).toEqual([{ id: "L9", qty: 3 }]);
    const plain = [{ id: "L9", qty: 3 }];
    expect(
      reduceDeliveredLineEntries({ status: "DELIVERED" }, held, plain, modesOf(CORRECT), true),
    ).toBe(plain);
  });

  it("delivered-0: a cut or take-off of a figureless live line on a DELIVERED order is 409 ORDER_DELIVERY_QUANTITIES_MISSING", () => {
    const legacy = [{ id: "L2", qty: 10, deliveredQty: 0, status: "DELIVERED" }];
    const code = (fn: () => void) => {
      try {
        fn();
        return null;
      } catch (e: any) {
        return e.getResponse().code;
      }
    };
    expect(
      code(() => assertDeliveredFiguresKnown("DELIVERED", legacy, [{ id: "L2", qty: 8 }])),
    ).toBe("ORDER_DELIVERY_QUANTITIES_MISSING");
    expect(
      code(() =>
        assertDeliveredFiguresKnown("DELIVERED", legacy, [{ id: "L2", action: "CANCEL" }]),
      ),
    ).toBe("ORDER_DELIVERY_QUANTITIES_MISSING");
    expect(
      code(() => assertDeliveredFiguresKnown("DELIVERED", legacy, [{ id: "L2", notes: "x" }])),
    ).toBeNull();
    expect(
      code(() => assertDeliveredFiguresKnown("CONFIRMED", legacy, [{ id: "L2", qty: 8 }])),
    ).toBeNull();
    expect(
      code(() => assertDeliveredFiguresKnown("DELIVERED", held, [{ id: "L1", qty: 8 }])),
    ).toBeNull();
  });
});
