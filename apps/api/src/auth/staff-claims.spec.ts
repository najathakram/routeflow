import { buildStaffClaims } from "./staff-claims";

const base = {
  id: "u1",
  username: "sam",
  role: "STAFF" as any,
  status: "ACTIVE" as any,
  forcePasswordChange: false,
  tenantId: "t1",
  isAdmin: false,
  canActAsDriver: true,
};

describe("buildStaffClaims (#2788: one builder for every staff token minter)", () => {
  it("emits the same claim keys whatever the caller passes", () => {
    const full = buildStaffClaims(base, "acme", true);
    // Apple/Google rows can carry null/undefined where password login has booleans.
    const sparse = buildStaffClaims(
      { ...base, forcePasswordChange: undefined, canActAsDriver: undefined, tenantId: undefined },
      undefined,
      false,
    );
    expect(Object.keys(sparse).sort()).toEqual(Object.keys(full).sort());
    expect(Object.keys(full).sort()).toEqual(
      [
        "canActAsDriver",
        "forcePasswordChange",
        "hasPassword",
        "isAdmin",
        "role",
        "status",
        "sub",
        "tenantId",
        "tenantSlug",
        "username",
      ].sort(),
    );
    expect(sparse).toMatchObject({
      forcePasswordChange: false,
      canActAsDriver: false,
      tenantId: null,
      tenantSlug: null,
    });
  });

  it("a TENANT_ADMIN is admin even when the flag is false", () => {
    expect(buildStaffClaims({ ...base, role: "TENANT_ADMIN" as any }, "acme", true).isAdmin).toBe(
      true,
    );
  });
});
