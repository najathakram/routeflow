/**
 * Row 562 S2a (specs/inventory-reset/PLAN.md §4): the pure reset rules.
 *  T2   the target unit per product: a real pack, a ladder row, the base; a product without the unit is left out.
 *  T11  a family-role parent: target 0 clears it, target 12 leaves it out (HAS_VARIANTS).
 *  T12  who may reset what (`mayResetScope`): fail closed for every role and scope it does not know.
 *  T17  inactive products are left out unless includeInactive.
 *  The preview token: stable under reordering and case, changed by any product joining the eligible set.
 */
import { ForbiddenException } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { resolveLadderLevel } from "@routeflow/pricing";
import {
  assertMayResetScope,
  mayResetScope,
  resetEligibility,
  resetPreviewToken,
  resetTargetFactor,
  resetTargetPieces,
  resetUnitLabels,
  type ResetCandidate,
} from "./stock-reset-scope";

const product = (over: Partial<ResetCandidate> = {}): ResetCandidate => ({
  kind: "STANDARD",
  isActive: true,
  hasVariants: false,
  inOpenCount: false,
  unitsPerBox: null,
  unit: null,
  packLabel: null,
  baseUnitLabel: null,
  units: [],
  ...over,
});
const A = product({ unitsPerBox: 12, unit: "Box" });
const B = product();
const C = product({
  units: [
    { label: "Case", factorToBase: 24 },
    { label: "Box", factorToBase: 12 },
  ],
});
const zero = { qty: 0, unitLabel: null };

describe("Row 562 S2a - the target unit (T2)", () => {
  it("2 Box: A (12 a box) = 24, C (row Box 12) = 24, B (no pack, no rows) has no Box", () => {
    const box = { qty: 2, unitLabel: "Box" };
    expect(resetTargetPieces(A, box)).toBe(24);
    expect(resetTargetPieces(C, box)).toBe(24);
    expect(resetTargetFactor(B, "Box")).toBeNull();
    expect(resetEligibility(B, box, false)).toBe("NO_SUCH_UNIT");
    expect(resetEligibility(A, box, false)).toBeNull();
  });

  it("the naive build (the sale ladder) would write 2 pieces for B: this is the wrong value T2 refuses", () => {
    const naive = resolveLadderLevel({ ...B, pricePerUnit: 0 }, [], "Box").factorToBase * 2;
    expect(naive).toBe(2);
    expect(resetTargetFactor(B, "Box")).toBeNull();
  });

  it("case-insensitive rows; the base unit by any of its names; a blank unit = pieces", () => {
    expect(resetTargetFactor(C, "case")).toBe(24);
    expect(resetTargetFactor(C, "Piece")).toBe(1);
    expect(resetTargetFactor(product({ baseUnitLabel: "Bag" }), "bag")).toBe(1);
    expect(resetTargetFactor(C, null)).toBe(1);
    expect(resetTargetFactor(C, "  ")).toBe(1);
  });

  it("a pack of 1 is not a unit; a corrupt row (factor 0) is never read", () => {
    expect(resetTargetFactor(product({ unitsPerBox: 1, unit: "Box" }), "Box")).toBeNull();
    expect(
      resetTargetFactor(product({ units: [{ label: "Tray", factorToBase: 0 }] }), "Tray"),
    ).toBeNull();
  });

  it("zero ignores the unit: B at 0 is eligible", () => {
    expect(resetEligibility(B, { qty: 0, unitLabel: "Box" }, false)).toBeNull();
    expect(resetTargetPieces(B, { qty: 0, unitLabel: "Box" })).toBe(0);
  });

  it("QTY_TOO_LARGE above 9,999,999 pieces", () => {
    expect(resetEligibility(A, { qty: 833_334, unitLabel: "Box" }, false)).toBe("QTY_TOO_LARGE");
    expect(resetEligibility(A, { qty: 833_333, unitLabel: "Box" }, false)).toBeNull();
  });

  it("the unit menu: the real pack and ladder rows over 1, never the base, each once", () => {
    expect(resetUnitLabels(A)).toEqual(["Box"]);
    expect(resetUnitLabels(B)).toEqual([]);
    expect(resetUnitLabels(C)).toEqual(["Case", "Box"]);
    expect(
      resetUnitLabels(
        product({ unitsPerBox: 12, unit: "Box", units: [{ label: "box", factorToBase: 12 }] }),
      ),
    ).toEqual(["Box"]);
  });
});

describe("Row 562 S2a - eligibility (T11, T17)", () => {
  it("T11 a family-role parent: 0 clears it, 12 leaves it out (HAS_VARIANTS)", () => {
    const parent = product({ hasVariants: true });
    expect(resetEligibility(parent, zero, false)).toBeNull();
    expect(resetEligibility(parent, { qty: 12, unitLabel: null }, false)).toBe("HAS_VARIANTS");
  });

  it("a FAMILY container is always left out", () => {
    expect(resetEligibility(product({ kind: "FAMILY" }), zero, true)).toBe("FAMILY");
  });

  it("T17 inactive: left out unless includeInactive", () => {
    const off = product({ isActive: false });
    expect(resetEligibility(off, zero, false)).toBe("INACTIVE");
    expect(resetEligibility(off, zero, true)).toBeNull();
  });

  it("a product in another open count is left out", () => {
    expect(resetEligibility(product({ inOpenCount: true }), zero, true)).toBe("IN_OPEN_COUNT");
  });
});

describe("Row 562 S2a - who may reset what (T12, fail closed)", () => {
  const all = { kind: "all" };
  const chosen = { kind: "chosen" };
  const T = "tenant-acme";
  const as = (role: unknown) => ({ role }) as { role?: string | null };

  it.each([
    [UserRole.TENANT_ADMIN, all, true],
    [UserRole.OPERATOR, all, false],
    [UserRole.DRIVER, all, false],
    [UserRole.CUSTOMER, all, false],
    [UserRole.TENANT_ADMIN, chosen, true],
    [UserRole.OPERATOR, chosen, true],
    [UserRole.DRIVER, chosen, false],
    [UserRole.CUSTOMER, chosen, false],
  ])("%s on %j -> %s", (role, scope, ok) => {
    expect(mayResetScope(as(role), T, scope)).toBe(ok);
  });

  // r2-b L1: the admin test is isAdminInTenant (TENANT_ADMIN in a tenant), so S2b never inherits a platform role.
  it.each([
    ["a platform admin, All", UserRole.SUPER_ADMIN, T, all],
    ["a platform admin, chosen", UserRole.SUPER_ADMIN, T, chosen],
    ["an admin with no tenant", UserRole.TENANT_ADMIN, null, all],
    ["an operator with no tenant", UserRole.OPERATOR, undefined, chosen],
    ["an unknown role", "OWNER", T, all],
    ["no role", undefined, T, chosen],
    ["a null role", null, T, chosen],
    ["an unknown scope kind", UserRole.TENANT_ADMIN, T, { kind: "everything" }],
    ["no scope kind", UserRole.TENANT_ADMIN, T, {}],
    ["no scope", UserRole.TENANT_ADMIN, T, null],
    ["a role spelled in lower case", "tenant_admin", T, all],
  ])("refuses %s", (_label, role, tenantId, scope) => {
    expect(mayResetScope(as(role), tenantId as any, scope as any)).toBe(false);
  });

  it("the refusal is a 403 RESET_ALL_ADMIN_ONLY with the admin-only message for All", () => {
    let e: any;
    try {
      assertMayResetScope(as(UserRole.OPERATOR), T, all);
    } catch (x) {
      e = x;
    }
    expect(e).toBeInstanceOf(ForbiddenException);
    expect(e.getResponse()).toMatchObject({
      code: "RESET_ALL_ADMIN_ONLY",
      message: "Only an account admin can reset all products.",
    });
    expect(() => assertMayResetScope(as(UserRole.OPERATOR), T, chosen)).not.toThrow();
  });
});

describe("Row 562 S2a - the preview token", () => {
  const base = {
    scope: {
      kind: "chosen" as const,
      categories: ["Snacks", "candy"],
      includeUncategorized: false,
      productIds: ["b", "a"],
    },
    target: { qty: 0, unitLabel: null },
    includeInactive: false,
    eligibleIds: ["p2", "p1"],
  };

  it("is the same for the same scope in another order or case", () => {
    const again = resetPreviewToken({
      ...base,
      scope: { ...base.scope, categories: ["CANDY", " snacks "], productIds: ["a", "b", "a"] },
      eligibleIds: ["p1", "p2"],
    });
    expect(again).toBe(resetPreviewToken(base));
    expect(resetPreviewToken(base)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("changes when a product joins, the target changes, or inactive products are included", () => {
    const t = resetPreviewToken(base);
    expect(resetPreviewToken({ ...base, eligibleIds: ["p1", "p2", "p3"] })).not.toBe(t);
    expect(resetPreviewToken({ ...base, target: { qty: 1, unitLabel: null } })).not.toBe(t);
    expect(resetPreviewToken({ ...base, includeInactive: true })).not.toBe(t);
  });

  it("a zero target ignores its unit", () => {
    expect(resetPreviewToken({ ...base, target: { qty: 0, unitLabel: "Box" } })).toBe(
      resetPreviewToken(base),
    );
  });
});
