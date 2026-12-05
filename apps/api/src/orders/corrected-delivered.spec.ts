import { ConflictException } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { basisFromRows } from "../invoices/delivered-basis-by-line";
import { correctedDeliveredFor, heldDeliveredFor } from "./corrected-delivered";
import { bookedPieces } from "./order-stock";
import { isAdminForCorrection } from "./delivered-line-edit-mode";
import { restateLineEvidence } from "./delivered-line-correction";
import { reduceDeliveredLineEntries } from "./delivered-line-lock";
import { lockedCopy } from "./delivered-line-copy";

describe("correctedDeliveredFor (SA-1514 R1, A2's rule)", () => {
  it("a cut lowers delivered to the new quantity", () => {
    expect(correctedDeliveredFor({ deliveredQty: 10 }, { finalQty: 8, struck: false })).toBe(8);
  });
  it("a raise leaves delivered where it was", () => {
    expect(correctedDeliveredFor({ deliveredQty: 10 }, { finalQty: 12, struck: false })).toBe(10);
  });
  it("a short line is not raised to the quantity", () => {
    expect(correctedDeliveredFor({ deliveredQty: 4 }, { finalQty: 8, struck: false })).toBe(4);
  });
  it("a take-off delivers 0", () => {
    expect(correctedDeliveredFor({ deliveredQty: 10 }, { finalQty: 10, struck: true })).toBe(0);
  });
});

describe("isAdminForCorrection (the SA-1513 seam)", () => {
  it("is a tenant admin in a tenant, nobody else", () => {
    expect(isAdminForCorrection(UserRole.TENANT_ADMIN, true)).toBe(true);
    expect(isAdminForCorrection(UserRole.TENANT_ADMIN, false)).toBe(false);
    expect(isAdminForCorrection(UserRole.OPERATOR, true)).toBe(false);
    expect(isAdminForCorrection(UserRole.SUPER_ADMIN, true)).toBe(false);
    expect(isAdminForCorrection(undefined, true)).toBe(false);
  });
});

describe("restateLineEvidence ROUTE basis (A3 M-d belt)", () => {
  it("answers a typed 409 with the ROUTE sentence, never an Error", async () => {
    const err = await restateLineEvidence(
      {},
      { orderId: "o1", tenantId: "t1", evidence: [] },
      { id: "l1" },
      8,
      "ROUTE",
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getResponse()).toMatchObject({
      code: "LINE_ALREADY_DELIVERED",
      message: lockedCopy("ROUTE"),
    });
  });
});

describe("reduceDeliveredLineEntries: unchanged price and unit on a CORRECT entry (A3 LOW 9)", () => {
  const held = [
    { id: "L1", productId: "p1", qty: 10, deliveredQty: 10, unitPrice: 2.5, unitLabel: null },
  ];
  const modes = new Map([["L1", { mode: "CORRECT", basis: "NONE" } as const]]);
  const run = (entry: Record<string, unknown>) =>
    reduceDeliveredLineEntries(
      { status: "CONFIRMED" },
      held,
      [{ id: "L1", ...entry }],
      modes as any,
    );

  it("drops a restated unitPrice and keeps the real qty change", () => {
    expect(run({ qty: 8, unitPrice: 2.5 })).toEqual([{ id: "L1", qty: 8 }]);
  });
  it("keeps a real price change", () => {
    expect(run({ qty: 8, unitPrice: 3 })).toEqual([{ id: "L1", qty: 8, unitPrice: 3 }]);
  });
  // IF-1S PR 6 reverses this one case: a CORRECT unit line now exists only on an invoice-led sale (a unit line is
  // UNIT otherwise), and its writer needs the restated label (UNIT_AWARE_LINE without it). It never reprices: the
  // held unit keeps its own snapshot. A restated price is still dropped (above).
  it("keeps a restated unitLabel on a unit line (IF-1S PR 6)", () => {
    const m = new Map([["L2", { mode: "CORRECT", basis: "NONE" } as const]]);
    const h2 = [
      { id: "L2", productId: "p1", qty: 10, deliveredQty: 10, unitPrice: 1, unitLabel: "case" },
    ];
    const out = reduceDeliveredLineEntries(
      { status: "CONFIRMED" },
      h2,
      [{ id: "L2", qty: 8, unitLabel: "case" }],
      m as any,
    );
    expect(out).toEqual([{ id: "L2", qty: 8, unitLabel: "case" }]);
  });
  it("a take-off DELETE becomes a CANCEL without the restated price", () => {
    expect(run({ action: "DELETE", unitPrice: 2.5 })).toEqual([{ id: "L1", action: "CANCEL" }]);
  });
});

describe("correctedDeliveredFor: SA-1520 (held figure is billing's; fully delivered stays delivered)", () => {
  const run = (held: { deliveredQty: number; qty: number }, e: object) =>
    correctedDeliveredFor(held, { finalQty: 13, struck: false, ...e });
  it("R4-G: a line billed in full (figure 12 of 12) raised to 13 is delivered 13", () => {
    expect(run({ deliveredQty: 12, qty: 12 }, {})).toBe(13);
  });
  it("a fully delivered line cut stays fully delivered at the new quantity", () => {
    expect(run({ deliveredQty: 12, qty: 12 }, { finalQty: 8 })).toBe(8);
  });
  it("a short line (6 of 12) raised keeps its figure", () => {
    expect(run({ deliveredQty: 6, qty: 12 }, {})).toBe(6);
  });
  it("R4-F: deliveredTo wins, and a short one stays below the quantity", () => {
    expect(run({ deliveredQty: 12, qty: 12 }, { finalQty: 12, deliveredTo: 8 })).toBe(8);
  });
  it("deliveredTo above the final quantity is a 400", () => {
    expect(() => run({ deliveredQty: 12, qty: 12 }, { finalQty: 12, deliveredTo: 13 })).toThrow(
      "Delivered can't be more than the quantity.",
    );
  });
});

/**
 * B1590 (decision 2026-12-02, O1, the surplus rule): a line held fully delivered (billing's figure >= qty) whose stored
 * column is ABOVE its quantity carries kept pieces (IF-1S PR 2's KEPT answer, or a legacy over-delivered line). A cut
 * keeps them: D' = final qty + surplus. A raise moves nothing inside them: D' = max(final qty, qty + surplus).
 */
describe("correctedDeliveredFor: B1590, the kept pieces above the quantity stay delivered", () => {
  const cut = (
    held: { deliveredQty: number; qty: number; bookedDelivered?: number },
    finalQty: number,
  ) => correctedDeliveredFor(held, { finalQty, struck: false });

  it("REG-B1590: a came-back cut on a kept line returns only the cut pieces ({q8, booked 10} cut to 6 is delivered 8)", () => {
    expect(cut({ deliveredQty: 8, qty: 8, bookedDelivered: 10 }, 6)).toBe(8);
  });
  it("REG-B1590: the same line cut to 7 is delivered 9, and cut to 1 is delivered 3", () => {
    expect(cut({ deliveredQty: 8, qty: 8, bookedDelivered: 10 }, 7)).toBe(9);
    expect(cut({ deliveredQty: 8, qty: 8, bookedDelivered: 10 }, 1)).toBe(3);
  });
  it("REG-B1590: a raise inside the kept pieces moves nothing (8 to 9 is delivered 10); a raise past them is the new quantity (12)", () => {
    expect(cut({ deliveredQty: 8, qty: 8, bookedDelivered: 10 }, 9)).toBe(10);
    expect(cut({ deliveredQty: 8, qty: 8, bookedDelivered: 10 }, 12)).toBe(12);
  });
  it("REG-B1590: a short kept line ({q4, figure 4, booked 6}) cut to 3 is delivered 5", () => {
    expect(cut({ deliveredQty: 4, qty: 4, bookedDelivered: 6 }, 3)).toBe(5);
  });
  it("REG-B1590 guard: with no surplus every answer is today's", () => {
    expect(cut({ deliveredQty: 10, qty: 10, bookedDelivered: 10 }, 8)).toBe(8);
    expect(cut({ deliveredQty: 10, qty: 10, bookedDelivered: 0 }, 8)).toBe(8);
    expect(cut({ deliveredQty: 6, qty: 10, bookedDelivered: 6 }, 8)).toBe(6);
    expect(cut({ deliveredQty: 6, qty: 10, bookedDelivered: 6 }, 4)).toBe(4);
    expect(cut({ deliveredQty: 10, qty: 10, bookedDelivered: 10 }, 12)).toBe(12);
    expect(cut({ deliveredQty: 10, qty: 10 }, 8)).toBe(8);
  });
  it("REG-B1590 pin: an explicit take-off (deliveredTo 0) of a kept line delivers 0", () => {
    const held = { deliveredQty: 8, qty: 8, bookedDelivered: 10 };
    expect(correctedDeliveredFor(held, { finalQty: 8, struck: false, deliveredTo: 0 })).toBe(0);
    expect(correctedDeliveredFor(held, { finalQty: 8, struck: true })).toBe(0);
  });
  it("REG-B1590: stock moves by the cut only (kept {q8, d10} cut to 6 books 10 to 8; box-unaware at pack 12 books 120 to 96)", () => {
    const basis = basisFromRows([{ orderItemId: "L", type: "DELIVERED", quantityDelivered: 10 }]);
    const settle = (line: Record<string, unknown>, pack?: number) => {
      const figure = heldDeliveredFor({ id: "L", qty: line.qty }, basis);
      const next = correctedDeliveredFor(
        { deliveredQty: figure, qty: line.qty, bookedDelivered: line.deliveredQty },
        { finalQty: 6, struck: false },
      );
      return bookedPieces(
        [line] as never,
        [{ ...line, qty: 6 }] as never,
        pack,
        "stable",
        new Map([["L", next]]),
      );
    };
    const plain = settle({ id: "L", productId: "p", qty: 8, deliveredQty: 10, unitLabel: "each" });
    expect([plain.before, plain.after]).toEqual([10, 8]);
    const boxUnaware = settle(
      {
        id: "L",
        productId: "p",
        qty: 8,
        deliveredQty: 10,
        unitsPerBox: null,
        boxes: null,
        pieces: null,
      },
      12,
    );
    expect([boxUnaware.before, boxUnaware.after]).toEqual([120, 96]);
  });
});
