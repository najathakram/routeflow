import type { ExecutionContext } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import * as shared from "@routeflow/types";
import { lastValueFrom, of } from "rxjs";
import { AccessInterceptor } from "./access.interceptor";
import { accessOf, INVOICES_AND_PAYMENTS, INVOICES_ONLY } from "./invoices-only";

class VendorBillsController {
  findAll() {}
}
class AuthController {
  login() {}
}
const OPERATOR = { sub: "u1", tenantId: "t1", role: UserRole.OPERATOR };

function setup(row: unknown = { deniedCapabilities: [] }) {
  const findFirst = jest.fn(async () => {
    if (row instanceof Error) throw row;
    return row;
  });
  const gate = new AccessInterceptor({ user: { findFirst } } as never);
  const handle = jest.fn(() => of("ran"));
  const call = async (user: unknown, cls: any = VendorBillsController, type = "http") =>
    lastValueFrom(
      await gate.intercept(
        {
          getType: () => type,
          getClass: () => cls,
          getHandler: () => cls.prototype.login ?? cls.prototype.findAll,
          switchToHttp: () => ({ getRequest: () => ({ user }) }),
        } as unknown as ExecutionContext,
        { handle },
      ),
    );
  return { call, findFirst, handle };
}

const REFUSAL = {
  status: 403,
  response: {
    code: "ACCESS_NOT_INCLUDED",
    message: "This isn't part of your access. Ask your account admin.",
  },
};

describe("AccessInterceptor (W-3531)", () => {
  it.each([INVOICES_ONLY, INVOICES_AND_PAYMENTS])(
    "refuses a person with %s, read by id and business with no deleted filter",
    async (value) => {
      const t = setup({ deniedCapabilities: [value] });
      await expect(t.call(OPERATOR)).rejects.toMatchObject(REFUSAL);
      expect(t.findFirst).toHaveBeenCalledWith({
        where: { id: "u1", tenantId: "t1" }, // so a removed person's row still limits
        select: { deniedCapabilities: true, grantedCapabilities: true },
      });
      expect(t.handle).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["no row", OPERATOR],
    ["no user id", { ...OPERATOR, sub: undefined }],
    ["no business", { ...OPERATOR, tenantId: null }],
  ])("refuses an operator with %s", async (_l, user) => {
    const t = setup(null);
    await expect(t.call(user)).rejects.toMatchObject(REFUSAL);
    expect(t.handle).not.toHaveBeenCalled();
  });

  it("a failed read throws and the handler is not called", async () => {
    const t = setup(new Error("db down"));
    await expect(t.call(OPERATOR)).rejects.toThrow("db down");
    expect(t.handle).not.toHaveBeenCalled();
  });

  it("an operator without the value passes after one read", async () => {
    const t = setup({ deniedCapabilities: ["SOMETHING_ELSE"] });
    await expect(t.call(OPERATOR)).resolves.toBe("ran");
    expect(t.findFirst).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a buyer token (no role)", { sub: "b1", type: "BUYER" }],
    ["no user", undefined],
    ["an admin", { ...OPERATOR, role: UserRole.TENANT_ADMIN }],
    ["a super admin", { ...OPERATOR, role: UserRole.SUPER_ADMIN, tenantId: null }],
    ["a driver", { ...OPERATOR, role: UserRole.DRIVER }],
    ["a customer", { ...OPERATOR, role: UserRole.CUSTOMER }],
  ])("%s passes with no read", async (_l, user) => {
    const t = setup(null);
    await expect(t.call(user)).resolves.toBe("ran");
    expect(t.findFirst).not.toHaveBeenCalled();
  });

  it("sign-in (a user row, no sub) and a call that is not http pass with no read", async () => {
    const t = setup(null);
    await expect(t.call({ id: "u1", role: UserRole.OPERATOR }, AuthController)).resolves.toBe(
      "ran",
    );
    await expect(t.call(OPERATOR, VendorBillsController, "ws")).resolves.toBe("ran");
    expect(t.findFirst).not.toHaveBeenCalled();
  });

  it("the two names are the shared ones; both stored is the stricter; no value or no column is no limit", () => {
    const of = (...deniedCapabilities: string[]) => accessOf({ deniedCapabilities });
    expect(["EVERYTHING", of(INVOICES_ONLY), of(INVOICES_AND_PAYMENTS)]).toEqual([
      ...shared.STAFF_ACCESS_VALUES,
    ]);
    expect(of(INVOICES_AND_PAYMENTS, INVOICES_ONLY)).toBe("INVOICES_ONLY");
    // a mistyped or future value limits, it never opens
    for (const odd of ["ALL_EXCEPT_INVOICE", "ALL_EXCEPT_INVOICING ", "ALL_EXCEPT_"])
      expect([of(odd), of(INVOICES_AND_PAYMENTS, odd)]).toEqual(["INVOICES_ONLY", "INVOICES_ONLY"]);
    expect(of("SOMETHING_ELSE")).toBeNull();
    expect(of()).toBeNull();
    expect(accessOf({})).toBeNull();
  });
});
