import { ForbiddenException } from "@nestjs/common";
import * as fs from "fs";
import * as path from "path";

jest.mock("./follow-up-worklist", () => ({
  MAX_FOLLOW_UP_PAGE: 50,
  followUpWorklist: jest.fn().mockResolvedValue({ rows: [], batch: 10, hasMore: false }),
}));
jest.mock("../common/tenant-time-zone", () => ({
  tenantTimeZone: jest.fn().mockResolvedValue("America/Chicago"),
}));

import { followUpWorklist } from "./follow-up-worklist";
import { FollowUpController } from "./follow-up.controller";

/** W-1490 PR-A2: the read-only GET over the worklist. It passes the REQUEST's tenant context, never null. */
const prisma = (tenantId: string | null) => ({ getTenantId: () => tenantId });
const policies = { resolve: jest.fn() };
const mocked = followUpWorklist as unknown as jest.Mock;

describe("FollowUpController", () => {
  beforeEach(() => mocked.mockClear());

  it("reads the worklist for the request's tenant with that tenant's context and zone", async () => {
    const p = prisma("t1");
    const c = new FollowUpController(p as never, policies as never, {} as never);
    await c.list({ limit: 5, offset: 10 });
    const [deps, tenantId, opts] = mocked.mock.calls[0];
    expect(tenantId).toBe("t1");
    expect(deps.tenantContext).not.toBeNull();
    expect(deps.tenantContext.getOrNull()).toBe("t1"); // the request tenant, not null
    expect(deps.db).toBe(p);
    expect(opts).toEqual({ timeZone: "America/Chicago", limit: 5, offset: 10 });
  });

  it("refuses a request with no tenant context", async () => {
    const c = new FollowUpController(prisma(null) as never, policies as never, {} as never);
    await expect(c.list({})).rejects.toThrow(ForbiddenException);
    expect(mocked).not.toHaveBeenCalled();
  });

  it("is guarded: staff with FINANCE only, and its only writes are the promise and dispute routes (W-1983, W-1984)", () => {
    const src = fs.readFileSync(path.join(__dirname, "follow-up.controller.ts"), "utf8");
    expect(src).toContain('@RequirePermission("FINANCE")');
    expect(src).toContain("@UseGuards(JwtAuthGuard, RolesGuard)");
    expect(src).toContain("@Roles(UserRole.OPERATOR)");
    expect(src.match(/@(Post|Put|Patch|Delete)\([^)]*\)/g)).toEqual([
      '@Post("promises")',
      '@Delete("promises/:invoiceId")',
      '@Post("disputes")',
      '@Post("disputes/:invoiceId/resolve")',
    ]);
  });
});
