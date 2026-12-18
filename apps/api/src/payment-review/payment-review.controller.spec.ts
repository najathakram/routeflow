import { BadRequestException, ForbiddenException } from "@nestjs/common";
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

  it("is guarded like the payments routes (FINANCE, staff only); its only writes are the two match POSTs (P3)", () => {
    const src = fs.readFileSync(path.join(__dirname, "payment-review.controller.ts"), "utf8");
    expect(src).toContain('@RequirePermission("FINANCE")');
    expect(src).toContain("@UseGuards(JwtAuthGuard, RolesGuard)");
    expect(src).toContain("@Roles(UserRole.OPERATOR)");
    expect(src.match(/@Post\("[^"]*"\)/g)).toEqual([
      '@Post("match/preview")',
      '@Post("match/apply")',
    ]);
    expect(src).not.toMatch(/@(Put|Patch|Delete)\(/);
    expect(src).not.toMatch(/@Require(Addon|PlanFlag)\(/);
  });
});
