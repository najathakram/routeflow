import { buildFallbackSourceKey, normaliseDocNumber, signClassOf } from "./sign-class";

// SA-1295 A1 C6 Rule 3: the fallback key carries the sign class, never an inferred kind.
describe("sign-class fallback key", () => {
  it("classes a non-negative net as untyped+ and a negative net as untyped-", () => {
    expect(signClassOf(10)).toBe("untyped+");
    expect(signClassOf(0)).toBe("untyped+");
    expect(signClassOf(null)).toBe("untyped+");
    expect(signClassOf(-0.01)).toBe("untyped-");
  });

  it("builds a key that carries the sign class and the source number", () => {
    expect(buildFallbackSourceKey("untyped+", "1001")).toBe("untyped+:1001");
    expect(buildFallbackSourceKey("untyped-", "1001")).toBe("untyped-:1001");
  });

  it("the same number in both sign classes gives two different keys", () => {
    expect(buildFallbackSourceKey("untyped+", "1001")).not.toBe(
      buildFallbackSourceKey("untyped-", "1001"),
    );
  });

  it("never carries an inferred kind in the key", () => {
    for (const sc of ["untyped+", "untyped-"] as const) {
      expect(buildFallbackSourceKey(sc, "77")).not.toMatch(/credit|memo|invoice|negative/i);
    }
  });

  it("keeps the number verbatim apart from trimming", () => {
    expect(buildFallbackSourceKey("untyped+", " 00123 ")).toBe("untyped+:00123");
  });
});

// REG-IF3B PR2 (panel 2026-12-03 ruling 1c): one document number, one key, whatever its case or spacing.
describe("REG-IF3B PR2 one key for one number", () => {
  it("case and outer spaces do not split a key", () => {
    expect(buildFallbackSourceKey("untyped+", " inv-1001 ")).toBe(
      buildFallbackSourceKey("untyped+", "INV-1001"),
    );
  });

  it("inner spacing collapses: two spaces, a tab and one space give one key", () => {
    const keys = ["INV  1001", "INV 1001", "INV	1001"].map((n) =>
      buildFallbackSourceKey("untyped+", n),
    );
    expect(new Set(keys).size).toBe(1);
    expect(normaliseDocNumber("  INV 	 1001 ")).toBe("inv 1001");
  });

  it("the sign class still keeps an invoice and a credit with one number apart", () => {
    expect(buildFallbackSourceKey("untyped+", "INV-1")).not.toBe(
      buildFallbackSourceKey("untyped-", "inv-1"),
    );
  });
});
