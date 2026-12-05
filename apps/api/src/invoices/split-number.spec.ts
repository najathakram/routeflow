import { escapeRegExp, nextSplitIndex, nextSplitNumber, pickRootNumber } from "./split-number";

const row = (id: string, invoiceNumber: string, status = "SENT", t = 0) => ({
  id,
  invoiceNumber,
  status,
  createdAt: new Date(1_700_000_000_000 + t),
});

describe("nextSplitIndex (T12)", () => {
  it("starts at 1 and counts the highest n numerically (-12 beats -9)", () => {
    expect(nextSplitIndex(["INV-2026-0042"], "INV-2026-0042")).toBe(1);
    expect(nextSplitIndex(["INV-2026-0042-9", "INV-2026-0042-12"], "INV-2026-0042")).toBe(13);
  });
  it("a regulated -R sibling carries its split's n but never counts as one itself", () => {
    expect(nextSplitIndex(["INV-2026-0042-1", "INV-2026-0042-1-R1"], "INV-2026-0042")).toBe(2);
    expect(nextSplitIndex(["INV-2026-0042-R1"], "INV-2026-0042")).toBe(1);
  });
  it("matches the root literally: dots and plus signs are not wildcards, another root is ignored", () => {
    expect(escapeRegExp("a.b+c")).toBe("a\\.b\\+c");
    expect(nextSplitIndex(["INVx2026-0042-5"], "INV.2026-0042")).toBe(1);
    expect(nextSplitIndex(["INV-2026-00420-5", "INV-2026-0042-2"], "INV-2026-0042")).toBe(3);
  });
});

describe("pickRootNumber", () => {
  it("a mixed regulated order's base and -R1 share a createdAt: the root is the base whatever the ids say (R-2017)", () => {
    const t = 7;
    expect(
      pickRootNumber([
        row("a", "INV-2026-0042-R1", "SENT", t),
        row("z", "INV-2026-0042", "SENT", t),
      ]),
    ).toBe("INV-2026-0042");
    expect(
      pickRootNumber([
        row("z", "INV-2026-0042-R1", "SENT", t),
        row("a", "INV-2026-0042", "SENT", t),
      ]),
    ).toBe("INV-2026-0042");
  });
  it("a root that is only a -R sibling is stripped to its base", () => {
    expect(pickRootNumber([row("a", "INV-2026-0042-R1", "SENT", 1)])).toBe("INV-2026-0042");
  });
  it("is the first invoice by createdAt then id, whatever its status", () => {
    expect(
      pickRootNumber([row("b", "INV-2026-0002", "SENT", 5), row("a", "INV-2026-0001", "SENT", 1)]),
    ).toBe("INV-2026-0001");
  });
  it("is null with no invoice or when all are VOID", () => {
    expect(pickRootNumber([])).toBeNull();
    expect(pickRootNumber([row("a", "INV-2026-0001", "VOID")])).toBeNull();
  });
  it("a base-numbered invoice after an all-VOID start is a re-issue and the new root", () => {
    expect(
      pickRootNumber([row("a", "INV-2026-0001", "VOID", 1), row("b", "INV-2026-0007", "SENT", 2)]),
    ).toBe("INV-2026-0007");
  });
});

describe("nextSplitNumber without a tenant (N1)", () => {
  it("returns null and reads nothing, rather than reading unscoped", async () => {
    const db = { invoice: { findMany: jest.fn() } };
    expect(await nextSplitNumber(db, null, "o1")).toBeNull();
    expect(await nextSplitNumber(db, undefined, "o1")).toBeNull();
    expect(db.invoice.findMany).not.toHaveBeenCalled();
  });
});
