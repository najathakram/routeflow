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
    await c.list({ limit: 5, offset: 10 }, { sub: "u1" } as never);
    const [deps, tenantId, opts] = mocked.mock.calls[0];
    expect(tenantId).toBe("t1");
    expect(deps.tenantContext).not.toBeNull();
    expect(deps.tenantContext.getOrNull()).toBe("t1"); // the request tenant, not null
    expect(deps.db).toBe(p);
    expect(opts).toEqual({ timeZone: "America/Chicago", limit: 5, offset: 10 });
  });

  it("turns collector=me into the caller's id and passes other values through (W-1985)", async () => {
    const c = new FollowUpController(prisma("t1") as never, policies as never, {} as never);
    await c.list({ collector: "me" }, { sub: "u1" } as never);
    await c.list({ collector: "unassigned" }, { sub: "u1" } as never);
    expect(mocked.mock.calls[0][2].collector).toBe("u1");
    expect(mocked.mock.calls[1][2].collector).toBe("unassigned");
  });

  it("passes snoozed through to the reader (W-2355)", async () => {
    const c = new FollowUpController(prisma("t1") as never, policies as never, {} as never);
    await c.list({ snoozed: true }, { sub: "u1" } as never);
    expect(mocked.mock.calls[0][2].snoozed).toBe(true);
  });

  it("answer and bring-back routes carry FINANCE (W-2355)", () => {
    const map = fs.readFileSync(
      path.join(__dirname, "../auth/permissions/permission-map.pinned.ts"),
      "utf8",
    );
    expect(map).toContain('"FollowUpController.answer": "FINANCE"');
    expect(map).toContain('"FollowUpController.bringBack": "FINANCE"');
  });

  it("refuses a request with no tenant context", async () => {
    const c = new FollowUpController(prisma(null) as never, policies as never, {} as never);
    await expect(c.list({}, { sub: "u1" } as never)).rejects.toThrow(ForbiddenException);
    expect(mocked).not.toHaveBeenCalled();
  });

  it("is guarded: staff with FINANCE only, and its only writes are the promise, dispute, collector and answer routes (W-1983, W-1984, W-1985, W-2355)", () => {
    const src = fs.readFileSync(path.join(__dirname, "follow-up.controller.ts"), "utf8");
    expect(src).toContain('@RequirePermission("FINANCE")');
    expect(src).toContain("@UseGuards(JwtAuthGuard, RolesGuard)");
    expect(src).toContain("@Roles(UserRole.OPERATOR)");
    expect(src.match(/@(Post|Put|Patch|Delete)\([^)]*\)/g)).toEqual([
      '@Post("promises")',
      '@Delete("promises/:invoiceId")',
      '@Post("disputes")',
      '@Post("disputes/:invoiceId/resolve")',
      '@Post("answers")',
      '@Post("answers/:invoiceId/bring-back")',
      '@Put("customers/:customerId/collector")',
    ]);
  });
});
