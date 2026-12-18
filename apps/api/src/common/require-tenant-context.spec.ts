import { ForbiddenException } from "@nestjs/common";
import { requireTenantContext } from "./require-tenant-context";

describe("requireTenantContext (one shared helper, #2998 / #3059)", () => {
  it("returns the ambient tenant id", () => {
    expect(requireTenantContext({ getTenantId: () => "t-1" })).toBe("t-1");
  });

  it.each([undefined, null, ""])("refuses %p with a coded 403 (fail closed)", (missing) => {
    let err: ForbiddenException | undefined;
    try {
      requireTenantContext({ getTenantId: () => missing as unknown as string });
    } catch (e) {
      err = e as ForbiddenException;
    }
    expect(err).toBeInstanceOf(ForbiddenException);
    expect(err?.getStatus()).toBe(403);
    expect(err?.getResponse()).toMatchObject({ code: "TENANT_CONTEXT_REQUIRED" });
  });
});
