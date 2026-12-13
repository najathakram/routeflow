import { ForbiddenException } from "@nestjs/common";
import * as fs from "fs";
import * as path from "path";

jest.mock("./payables-reader", () => ({
  readPayables: jest.fn().mockResolvedValue({ asOf: "x", day: "2026-12-12", rows: [], totals: {} }),
}));
jest.mock("../common/tenant-time-zone", () => ({
  tenantTimeZone: jest.fn().mockResolvedValue("America/Chicago"),
}));

import { readPayables } from "./payables-reader";
import { PayablesController } from "./payables.controller";

/** W-2005 test 11: the read-only GET passes the REQUEST's business, zone and context, never null. */
const prisma = (tenantId: string | null) => ({ getTenantId: () => tenantId });
const mocked = readPayables as unknown as jest.Mock;

describe("PayablesController", () => {
  beforeEach(() => mocked.mockClear());

  it("passes the request's business, zone and context, refuses a request with none, and is read only", async () => {
    const p = prisma("t1");
    await new PayablesController(p as never).getApAging();
    const [db, scope] = mocked.mock.calls[0];
    expect(db).toBe(p);
    expect(scope.tenantId).toBe("t1");
    expect(scope.zone).toBe("America/Chicago");
    expect(scope.now).toBeInstanceOf(Date);
    expect(scope.tenantContext.getOrNull()).toBe("t1");

    mocked.mockClear();
    await expect(new PayablesController(prisma(null) as never).getApAging()).rejects.toThrow(
      ForbiddenException,
    );
    expect(mocked).not.toHaveBeenCalled();

    const src = fs.readFileSync(path.join(__dirname, "payables.controller.ts"), "utf8");
    expect(src).toContain('@RequirePermission("FINANCE", "PRICING")');
    expect(src).toContain('@RequirePlanFlag("flag.reports")');
    expect(src).toContain("@Roles(UserRole.OPERATOR)");
    expect(src).not.toMatch(/@(Post|Put|Patch|Delete)\(/);
  });
});
