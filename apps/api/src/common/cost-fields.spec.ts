import { UserRole } from "@prisma/client";
import { maySeeCost } from "./cost-fields";

describe("maySeeCost (W-1498 T9, SA-1548 s8)", () => {
  it("TENANT_ADMIN and SUPER_ADMIN see cost", () => {
    expect(maySeeCost({ role: UserRole.TENANT_ADMIN, deniedGroups: [] })).toBe(true);
    expect(maySeeCost({ role: UserRole.SUPER_ADMIN, deniedGroups: [] })).toBe(true);
  });

  it("an OPERATOR sees cost only while PRICING is not denied", () => {
    expect(maySeeCost({ role: UserRole.OPERATOR, deniedGroups: [] })).toBe(true);
    expect(maySeeCost({ role: UserRole.OPERATOR, deniedGroups: ["ORDERS"] })).toBe(true);
    expect(maySeeCost({ role: UserRole.OPERATOR, deniedGroups: ["PRICING"] })).toBe(false);
  });

  it("an OPERATOR whose denied groups were not read is refused (fail closed)", () => {
    expect(maySeeCost({ role: UserRole.OPERATOR, deniedGroups: undefined })).toBe(false);
  });

  it("everyone else is refused", () => {
    expect(maySeeCost({ role: UserRole.DRIVER, deniedGroups: [] })).toBe(false);
    expect(maySeeCost({ role: UserRole.CUSTOMER, deniedGroups: [] })).toBe(false);
    expect(maySeeCost({ role: undefined, deniedGroups: [] })).toBe(false);
    expect(maySeeCost({ role: null, deniedGroups: [] })).toBe(false);
  });
});
