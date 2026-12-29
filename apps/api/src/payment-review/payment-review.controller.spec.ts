import { BadRequestException, ForbiddenException, RequestMethod } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { UserRole } from "@prisma/client";
import { ROLES_KEY } from "../auth/decorators/roles.decorator";
import { RolesGuard } from "../auth/guards/roles.guard";
import { PERMISSION_KEY } from "../auth/permissions/permission.decorators";
import { PERMISSION_MAP } from "../auth/permissions/permission-map.pinned";
import * as fs from "fs";
import * as path from "path";

jest.mock("./payment-review-reader", () => ({
  MAX_PAYMENT_REVIEW_PAGE: 50,
  readPaymentReview: jest
    .fn()
    .mockResolvedValue({ category: "UNAPPLIED", rows: [], hasMore: false }),
}));
jest.mock("../common/tenant-time-zone", () => ({
  tenantTimeZone: jest.fn().mockResolvedValue("America/Chicago"),
}));

import { PaymentReviewController } from "./payment-review.controller";
import { readPaymentReview } from "./payment-review-reader";

/** W-1491 PR-1: the read-only GET over the review reader. It passes the REQUEST's tenant context, never null. */
const prisma = (tenantId: string | null) => ({ getTenantId: () => tenantId });
const mocked = readPaymentReview as unknown as jest.Mock;

describe("PaymentReviewController", () => {
  beforeEach(() => mocked.mockClear());

  it("reads one category for the request's tenant with that tenant's context and zone", async () => {
    const p = prisma("t1");
    const c = new PaymentReviewController(p as never, {} as never);
    await c.list({ category: "DISPUTED", limit: 5, offset: 10 });
    const [deps, tenantId, category, opts] = mocked.mock.calls[0];
    expect(tenantId).toBe("t1");
    expect(category).toBe("DISPUTED");
    expect(deps.tenantContext.getOrNull()).toBe("t1");
    expect(deps.db).toBe(p);
    expect(opts).toEqual({ timeZone: "America/Chicago", limit: 5, offset: 10 });
  });

  it("refuses a request with no tenant context", async () => {
    const c = new PaymentReviewController(prisma(null) as never, {} as never);
    await expect(c.list({ category: "DISPUTED" })).rejects.toThrow(ForbiddenException);
    expect(mocked).not.toHaveBeenCalled();
  });

  it("refuses a category that is not on the list", async () => {
    const c = new PaymentReviewController(prisma("t1") as never, {} as never);
    await expect(c.list({ category: "NOPE" as never })).rejects.toThrow(BadRequestException);
    expect(mocked).not.toHaveBeenCalled();
  });

  it("is guarded like the payments routes (FINANCE, staff only); its writes are only the P2 and P3 POSTs", () => {
    const src = fs.readFileSync(path.join(__dirname, "payment-review.controller.ts"), "utf8");
    expect(src).toContain('@RequirePermission("FINANCE")');
    expect(src).toContain("@UseGuards(JwtAuthGuard, RolesGuard)");
    expect(src).toContain("@Roles(UserRole.OPERATOR)");
    expect(src.match(/@Post\("[^"]*"\)/g)).toEqual([
      '@Post("match/preview")',
      '@Post("match/apply")',
      '@Post("keep")',
      '@Post("restore")',
      '@Post("flag")',
      '@Post("clear-flag")',
    ]);
    expect(src).not.toMatch(/@(Put|Patch|Delete)\(/);
    expect(src).not.toMatch(/@Require(Addon|PlanFlag)\(/);
  });
});

/** W-1491 P2 (T12c, L-438): the REAL RolesGuard and Reflector in front of every write route. */
describe("PaymentReviewController write routes through the real guard (W-1491 P2)", () => {
  const ROUTES = ["keep", "restore", "flag", "clearFlag"] as const;
  const ctxFor = (handler: unknown, user: object) =>
    ({
      getHandler: () => handler,
      getClass: () => PaymentReviewController,
      switchToHttp: () => ({
        getRequest: () => ({ user, method: "POST", url: "/api/v1/payment-review/x" }),
      }),
    }) as never;
  const operator = { sub: "u1", role: "OPERATOR", tenantId: "t1" };
  const permissions = (held: boolean) =>
    ({
      mode: () => "live",
      hasAny: jest.fn().mockResolvedValue(held),
      effective: async () => ({ groups: [], version: 1 }),
    }) as never;

  it.each(ROUTES)("%s is a POST that names FINANCE and OPERATOR itself", (name) => {
    const handler = (PaymentReviewController.prototype as never as Record<string, unknown>)[name];
    expect(typeof handler).toBe("function");
    const reflector = new Reflector();
    expect(reflector.get(ROLES_KEY, handler as never)).toEqual([UserRole.OPERATOR]);
    expect(reflector.get(PERMISSION_KEY, handler as never)).toEqual(["FINANCE"]);
    expect(Reflect.getMetadata("method", handler as never)).toBe(RequestMethod.POST);
  });

  it.each(ROUTES)(
    "%s refuses a staff member without FINANCE (403) and admits one with it",
    async (name) => {
      const handler = (PaymentReviewController.prototype as never as Record<string, unknown>)[name];
      const denied = new RolesGuard(new Reflector(), permissions(false));
      await expect(
        Promise.resolve(denied.canActivate(ctxFor(handler, operator))),
      ).rejects.toBeInstanceOf(ForbiddenException);
      const allowed = new RolesGuard(new Reflector(), permissions(true));
      await expect(allowed.canActivate(ctxFor(handler, operator))).resolves.toBe(true);
      for (const role of ["CUSTOMER", "DRIVER"])
        expect(await allowed.canActivate(ctxFor(handler, { ...operator, role }))).toBe(false);
    },
  );

  it("the permission map pins every new route to FINANCE", () => {
    for (const name of ROUTES)
      expect(PERMISSION_MAP[`PaymentReviewController.${name}`]).toBe("FINANCE");
  });
});
