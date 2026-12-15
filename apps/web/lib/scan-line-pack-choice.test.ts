import { billLineUnit } from "@routeflow/pricing";
import {
  boxesTapPack,
  scanLinePackChoice,
  scanLinePackFields,
  undecidedCount,
} from "./scan-line-pack-choice";

const boxed = { productUnitsPerBox: 24, packSize: null };

describe("scan line pack choice (W-2149)", () => {
  it("a line linked to a boxed product (unitsPerBox 24) with no printed pack is undecided and blocks Create", () => {
    expect(scanLinePackChoice(boxed).decided).toBe(false);
    expect(undecidedCount([boxed])).toBe(1);
  });

  it("the product pack is a hint, never pre-selected", () => {
    const s = scanLinePackChoice(boxed);
    expect(s.hint).toBe(24);
    expect(s.choice).toBeUndefined();
  });

  it("Boxes of 24 tap sends packSize 24", () => {
    expect(boxesTapPack(boxed)).toBe(24);
    expect(boxesTapPack({ ...boxed, ppb: 12 })).toBe(12);
    expect(scanLinePackFields({ ...boxed, packSize: 12 })).toEqual({ packSize: 12 });
    expect(boxesTapPack({ productUnitsPerBox: 24, ppb: 1 })).toBeNull();
  });

  it("Pieces tap sends unitLabel 'Piece', no packSize key, and billLineUnit reads stated", () => {
    const line = scanLinePackFields({ ...boxed, choice: "pieces" });
    expect(line).toEqual({ unitLabel: "Piece" });
    expect("packSize" in line).toBe(false);
    expect(scanLinePackChoice({ ...boxed, choice: "pieces" }).decided).toBe(true);
    const u = billLineUnit({ packSize: null, unitLabel: line.unitLabel });
    expect(u.stated).toBe(true);
  });

  it("an undecided line omits the packSize key, never null", () => {
    const line = scanLinePackFields(boxed);
    expect("packSize" in line).toBe(false);
    expect("unitLabel" in line).toBe(false);
  });

  it("a printed pack, or a product that is not boxed, needs no choice", () => {
    expect(scanLinePackChoice({ productUnitsPerBox: 24, packSize: 24 }).decided).toBe(true);
    expect(scanLinePackChoice({ productUnitsPerBox: 1, packSize: null }).decided).toBe(true);
    expect(scanLinePackChoice({ packSize: null }).decided).toBe(true);
    expect(scanLinePackFields({ productUnitsPerBox: 1, choice: "pieces" })).toEqual({});
  });
});
