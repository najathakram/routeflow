import { ForbiddenException, Logger } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { UserRole } from "@prisma/client";
import { PERMISSION_KEY } from "../auth/permissions/permission.decorators";
import { OperatorPermissionsService } from "../auth/permissions/operator-permissions.service";
import { OrdersController } from "./orders.controller";

/**
 * IF-6b (box 6 = A): the packing slip is for anyone who can open the document. An invoice opens for FINANCE or
 * ORDERS, an order for ORDERS; DISPATCH keeps the slip it has today. So a FINANCE-only operator may print an
 * INVOICE's slip and may not print an ORDER's. Customers and drivers stay out (@Roles is unchanged).
 */
describe("POST /orders/packing-slips: who may print (IF-6b)", () => {
  const groupsOf = (fn: unknown) =>
    [...(new Reflector().get<string[]>(PERMISSION_KEY, fn as never) ?? [])].sort();

  function build(
    held: string[] | "ADMIN",
    opts: { mode?: "shadow" | "live"; lookupThrows?: boolean } = {},
  ) {
    const slips = { generate: jest.fn(async () => ({ url: null, included: [], skipped: [] })) };
    const permissions = {
      mode: jest.fn(() => opts.mode ?? "live"),
      hasAny: jest.fn(async (_u: unknown, groups: string[]) => {
        if (opts.lookupThrows) throw new Error("db down");
        return held === "ADMIN" ? true : groups.some((g) => held.includes(g));
      }),
    } as unknown as OperatorPermissionsService;
    const c = new OrdersController(
      {} as never,
      {} as never,
      {} as never,
      slips as never,
      {} as never,
      undefined,
      permissions,
    );
    return { c, slips, permissions };
  }
  const user = (role: UserRole = UserRole.OPERATOR) =>
    ({ sub: "u1", role, tenantId: "t1" }) as never;

  it("the route is open to ORDERS, DISPATCH or FINANCE (the shadow guard and the pinned map read this)", () => {
    expect(groupsOf(OrdersController.prototype.packingSlips)).toEqual([
      "DISPATCH",
      "FINANCE",
      "ORDERS",
    ]);
  });

  it("a FINANCE-only operator prints an invoice's slip", async () => {
    const { c, slips } = build(["FINANCE"]);
    await c.packingSlips({ invoiceIds: ["i1"] } as never, user());
    expect(slips.generate).toHaveBeenCalledWith(undefined, ["i1"]);
  });

  it("a FINANCE-only operator is refused an order's slip, and a mixed request, with nothing generated", async () => {
    const { c, slips } = build(["FINANCE"], { mode: "live" });
    await expect(c.packingSlips({ orderIds: ["o1"] } as never, user())).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(
      c.packingSlips({ orderIds: ["o1"], invoiceIds: ["i1"] } as never, user()),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(slips.generate).not.toHaveBeenCalled();
  });

  it.each([["ORDERS"], ["DISPATCH"]])(
    "today's holders of %s still print an order's slip (guard)",
    async (g) => {
      const { c, slips } = build([g]);
      await c.packingSlips({ orderIds: ["o1"] } as never, user());
      expect(slips.generate).toHaveBeenCalledWith(["o1"], undefined);
    },
  );

  it("an admin prints both", async () => {
    const { c, slips } = build("ADMIN");
    await c.packingSlips(
      { orderIds: ["o1"], invoiceIds: ["i1"] } as never,
      user(UserRole.TENANT_ADMIN),
    );
    expect(slips.generate).toHaveBeenCalledWith(["o1"], ["i1"]);
  });

  it("an operator holding none of the three is refused an invoice's slip too", async () => {
    const { c, slips } = build(["CATALOG"], { mode: "live" });
    await expect(c.packingSlips({ invoiceIds: ["i1"] } as never, user())).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(slips.generate).not.toHaveBeenCalled();
  });

  describe("the guard's mode rule (roles.guard.ts checkGroups)", () => {
    let warn: jest.SpyInstance;
    let error: jest.SpyInstance;
    beforeEach(() => {
      warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
      error = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    });
    afterEach(() => jest.restoreAllMocks());

    it("shadow (the default): a FINANCE-only operator's order slip is allowed, generate runs, one would-deny is logged", async () => {
      const { c, slips } = build(["FINANCE"], { mode: "shadow" });
      await c.packingSlips({ orderIds: ["o1"] } as never, user());
      expect(slips.generate).toHaveBeenCalledWith(["o1"], undefined);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toBe(
        "would-deny groups=ORDERS|DISPATCH handler=OrdersController.packingSlips doc=order tenant=t1",
      );
    });

    it("shadow: an operator with none of the three is allowed an invoice's slip with an invoice would-deny", async () => {
      const { c, slips } = build(["CATALOG"], { mode: "shadow" });
      await c.packingSlips({ invoiceIds: ["i1"] } as never, user());
      expect(slips.generate).toHaveBeenCalledWith(undefined, ["i1"]);
      expect(warn.mock.calls[0][0]).toBe(
        "would-deny groups=ORDERS|DISPATCH|FINANCE handler=OrdersController.packingSlips doc=invoice tenant=t1",
      );
    });

    it("a holder is never logged, in either mode (guard)", async () => {
      for (const mode of ["shadow", "live"] as const) {
        const { c } = build(["ORDERS"], { mode });
        await c.packingSlips({ orderIds: ["o1"], invoiceIds: ["i1"] } as never, user());
      }
      expect(warn).not.toHaveBeenCalled();
    });

    it("live: the refusal is the guard's own PERMISSION_DENIED with the groups, and nothing is generated", async () => {
      const { c, slips } = build(["FINANCE"], { mode: "live" });
      const err = await c.packingSlips({ orderIds: ["o1"] } as never, user()).catch((e) => e);
      expect(err).toBeInstanceOf(ForbiddenException);
      expect(err.getResponse()).toMatchObject({
        code: "PERMISSION_DENIED",
        groups: ["ORDERS", "DISPATCH"],
      });
      expect(slips.generate).not.toHaveBeenCalled();
    });

    it("a throwing lookup: shadow logs and allows, live rethrows and generates nothing", async () => {
      const shadow = build(["FINANCE"], { mode: "shadow", lookupThrows: true });
      await shadow.c.packingSlips({ orderIds: ["o1"] } as never, user());
      expect(shadow.slips.generate).toHaveBeenCalledTimes(1);
      expect(error).toHaveBeenCalledTimes(1);
      const live = build(["FINANCE"], { mode: "live", lookupThrows: true });
      await expect(live.c.packingSlips({ orderIds: ["o1"] } as never, user())).rejects.toThrow(
        "db down",
      );
      expect(live.slips.generate).not.toHaveBeenCalled();
    });

    it("mode() throwing fails closed, not open", async () => {
      const { c, slips, permissions } = build(["FINANCE"], { mode: "shadow" });
      (permissions.mode as jest.Mock).mockImplementation(() => {
        throw new Error("no mode");
      });
      await expect(c.packingSlips({ orderIds: ["o1"] } as never, user())).rejects.toThrow(
        "no mode",
      );
      expect(slips.generate).not.toHaveBeenCalled();
    });
  });
});
