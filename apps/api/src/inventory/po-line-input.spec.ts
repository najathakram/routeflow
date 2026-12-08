import { buildPOLine, derivedCaseCost } from "@routeflow/pricing";
import { poLineFromInput } from "./po-line-input";

/**
 * W-1756: an unchanged save of a boxed PO line never moves its stored cost. The edit form reads a stored case line
 * back at `derivedCaseCost` (from the 2 dp total) and sends that figure with the line's cases, loose pieces and pack;
 * `poLineFromInput(sent, stored)` must hand back the stored per-piece cost and total bit-for-bit.
 */

const rowOf = (o: ReturnType<typeof buildPOLine>) => ({
  unitCost: o.unitCost,
  packSize: o.packSize,
  totalCost: o.totalCost,
  qtyOrdered: o.qtyOrdered,
});

/** the payload the form sends for an untouched stored row (purchase-orders-edit.ts buildUpdateItems) */
const readBackOf = (row: ReturnType<typeof rowOf>, cases: number, loosePieces: number) => ({
  packSize: row.packSize,
  caseCost: derivedCaseCost(row.unitCost, row.packSize!, row),
  cases,
  loosePieces,
});

describe("poLineFromInput: the loose-piece round trip (W-1756)", () => {
  it("REG-W-1756-SWEEP: an unchanged read-back keeps the stored unit cost and total, packs 2 to 24", () => {
    const wrong: string[] = [];
    let checked = 0;
    for (let pack = 2; pack <= 24; pack++) {
      for (const typed of [10, 11, 7.77]) {
        for (let loose = 1; loose < pack; loose++) {
          for (const cases of [1, 7, 5000]) {
            const created = buildPOLine({
              packSize: pack,
              caseCost: typed,
              cases,
              loosePieces: loose,
            });
            const row = rowOf(created);
            const got = poLineFromInput(readBackOf(row, cases, loose), row);
            checked++;
            if (got.unitCost !== row.unitCost || got.totalCost !== row.totalCost)
              wrong.push(
                `pack ${pack} case ${typed} ${cases}+${loose}: ${got.unitCost}/${got.totalCost} != ${row.unitCost}/${row.totalCost}`,
              );
          }
        }
      }
    }
    expect(checked).toBe(2484);
    expect(wrong).toEqual([]);
  });

  it("REG-W-1756-SWEEP, pack 3: case 10.00, 1 box + 1 loose keeps 3.3333 (3.3325 before)", () => {
    const three = rowOf(buildPOLine({ packSize: 3, caseCost: 10, cases: 1, loosePieces: 1 }));
    const gotThree = poLineFromInput(readBackOf(three, 1, 1), three);
    expect([String(gotThree.unitCost), String(gotThree.totalCost)]).toEqual(["3.3333", "13.33"]);
  });

  it("REG-W-1756-SWEEP, pack 12: case 11.00, 2 boxes + 1 loose keeps 0.9167 (0.9168 before)", () => {
    const twelve = rowOf(buildPOLine({ packSize: 12, caseCost: 11, cases: 2, loosePieces: 1 }));
    const gotTwelve = poLineFromInput(readBackOf(twelve, 2, 1), twelve);
    expect([String(gotTwelve.unitCost), String(gotTwelve.totalCost)]).toEqual(["0.9167", "22.92"]);
  });

  it("pin: three saves in a row leave the read-back case cost identical", () => {
    let row = rowOf(buildPOLine({ packSize: 3, caseCost: 10, cases: 1, loosePieces: 1 }));
    const first = derivedCaseCost(row.unitCost, 3, row);
    for (let i = 0; i < 3; i++) {
      const got = poLineFromInput(readBackOf(row, 1, 1), row);
      row = rowOf(got);
      expect(derivedCaseCost(row.unitCost, 3, row)).toBe(first);
    }
  });

  it("pin: a create-path line (no stored row) is built as entered", () => {
    const got = poLineFromInput({ packSize: 3, caseCost: 9.9975, cases: 1, loosePieces: 1 }, null);
    expect([String(got.unitCost), String(got.totalCost)]).toEqual(["3.3325", "13.33"]);
  });

  it("pin: a typed case cost, a real 4 dp edit and a changed pack are built as entered", () => {
    const row = rowOf(buildPOLine({ packSize: 3, caseCost: 10, cases: 1, loosePieces: 1 }));
    const at = (o: Record<string, unknown>) =>
      poLineFromInput({ ...readBackOf(row, 1, 1), ...o }, row);
    expect([at({ caseCost: 12 }).unitCost, at({ caseCost: 12 }).totalCost]).toEqual([4, 16]);
    expect(at({ caseCost: 9.9976 }).unitCost).toBe(3.3325);
    expect(at({ packSize: 4 }).qtyOrdered).toBe(5);
    expect(at({ packSize: 4 }).unitCost).toBe(2.4994);
  });
});
