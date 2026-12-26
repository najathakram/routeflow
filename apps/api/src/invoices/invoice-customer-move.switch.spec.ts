import { ConflictException } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { assertChangeCustomerOn, isChangeCustomerOn } from "./change-customer-switch";
import { InvoiceCustomerMove } from "./invoice-customer-move";

/**
 * W-1954 A3: the `invoice_change_customer` switch. Off refuses a tenant user's move (409 CHANGE_CUSTOMER_OFF) before anything is
 * read; SUPER_ADMIN (support's fix path) and an exact Undo stay allowed. The order screen's "Change customer" posts to the same
 * route, so one refusal covers the invoice route and the order reuse.
 */
const READ_REACHED = "READ_REACHED";
/** A prisma that answers the tenant id and throws on any other use: reaching it means the switch let the request through. */
const prisma = new Proxy(
  // W-2915: an operator's "may edit sent invoices" reads their user row before the invoice
  { getTenantId: () => "t-acme", user: { findFirst: async () => null } },
  {
    get: (t, k) => {
      if (k in t) return (t as any)[k];
      return () => {
        throw new Error(READ_REACHED);
      };
    },
  },
) as any;

const cfg = (mode: string | Error) => ({
  getEffectiveMode: jest.fn().mockImplementation(async (_t: string, _k: string) => {
    if (mode instanceof Error) throw mode;
    return mode;
  }),
});
const mover = (featureConfig?: ReturnType<typeof cfg>) =>
  new InvoiceCustomerMove(prisma, {} as any, {} as any, {} as any, featureConfig as any);
const dto = { customerId: "c-2", expectedUpdatedAt: "2026-12-12T00:00:00.000Z" } as any;
const as = (role: UserRole) =>
  ({ userId: "u1", tenantId: "t-acme", role }) as unknown as JwtPayload;

describe("invoice_change_customer switch", () => {
  it("mode off: operator move refused CHANGE_CUSTOMER_OFF (invoice route and order reuse)", async () => {
    const config = cfg("off");
    const err = await mover(config)
      .move("inv-1", dto, as(UserRole.OPERATOR))
      .catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: API_ERROR_CODES.CHANGE_CUSTOMER_OFF });
    expect(config.getEffectiveMode).toHaveBeenCalledWith("t-acme", "invoice_change_customer");
  });

  it("mode off: an admin of the business is refused too", async () => {
    const err = await mover(cfg("off"))
      .move("inv-1", dto, as(UserRole.TENANT_ADMIN))
      .catch((e) => e);
    expect(err?.getResponse?.()).toMatchObject({ code: "CHANGE_CUSTOMER_OFF" });
  });

  it("mode off: a named Undo that is not an exact reversal is a plain move and is refused", async () => {
    await expect(
      assertChangeCustomerOn(cfg("off") as any, "t-acme", as(UserRole.OPERATOR), false),
    ).rejects.toMatchObject({
      status: 409,
    });
  });

  it("mode off: SUPER_ADMIN move and Undo still allowed", async () => {
    // SUPER_ADMIN is not refused: the request reaches the invoice read.
    await expect(mover(cfg("off")).move("inv-1", dto, as(UserRole.SUPER_ADMIN))).rejects.toThrow(
      READ_REACHED,
    );
    // An exact Undo (the move's own facts say so) is exempt for a tenant user.
    await expect(
      assertChangeCustomerOn(cfg("off") as any, "t-acme", as(UserRole.OPERATOR), true),
    ).resolves.toBeUndefined();
    // The request that names an Undo passes the first, pre-read check.
    await expect(
      mover(cfg("off")).move("inv-1", { ...dto, undoOf: "audit-1" }, as(UserRole.OPERATOR)),
    ).rejects.toThrow(READ_REACHED);
  });

  it("guard: on, unset, no config service and a failed read all keep change customer (today's behavior)", async () => {
    for (const config of [cfg("on"), cfg("unset"), cfg(new Error("db blip")), undefined]) {
      await expect(mover(config).move("inv-1", dto, as(UserRole.OPERATOR))).rejects.toThrow(
        READ_REACHED,
      );
    }
    expect(await isChangeCustomerOn(undefined, "t-acme")).toBe(true);
    expect(await isChangeCustomerOn(cfg("off") as any, null)).toBe(true);
    expect(await isChangeCustomerOn(cfg("off") as any, "t-acme")).toBe(false);
  });
});
