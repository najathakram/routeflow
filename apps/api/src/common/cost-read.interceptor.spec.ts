import { of } from "rxjs";
import { UserRole } from "@prisma/client";
import { mayReadCostRows as costVisibleFor } from "../audit/audit.controller";
import { CostRead } from "./cost-fields";
import { principal, prismaDenying, throughCostRead } from "./testing/cost-read-harness";

const redact = (b: { amount: number | null }) => ({ ...b, amount: null, costVisible: false });

class Fake {
  @CostRead("refuse") refused() {}
  @CostRead({ anyOf: ["PRICING", "REPORTS"] }) either() {}
  @CostRead(redact) mixed() {}
  plain() {}
}

const hidden = () => prismaDenying(["PRICING"]);
const run = (m: string, role: UserRole, prisma: unknown, body?: unknown) =>
  throughCostRead(
    Fake,
    m,
    principal(role),
    prisma,
    jest.fn().mockReturnValue(of(body ?? { amount: 5 })),
  );

describe("CostReadInterceptor", () => {
  it("refuse: a hidden caller gets 403 groups[PRICING] before the handler runs, with PERMISSIONS_MODE shadow", async () => {
    const { run: go, handler } = run("refused", UserRole.OPERATOR, hidden());
    await expect(go()).rejects.toMatchObject({
      status: 403,
      response: { groups: ["PRICING"] },
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it("refuse: admins and a PRICING holder run the handler", async () => {
    for (const [role, prisma] of [
      [UserRole.TENANT_ADMIN, hidden()],
      [UserRole.OPERATOR, prismaDenying([])],
    ] as const) {
      await expect(run("refused", role, prisma).run()).resolves.toEqual({ amount: 5 });
    }
  });

  it("refuse: a driver is refused", async () => {
    await expect(run("refused", UserRole.DRIVER, hidden()).run()).rejects.toMatchObject({
      status: 403,
    });
  });

  it("anyOf: refused only when every group is denied", async () => {
    await expect(
      run("either", UserRole.OPERATOR, prismaDenying(["PRICING"])).run(),
    ).resolves.toBeDefined();
    await expect(
      run("either", UserRole.OPERATOR, prismaDenying(["PRICING", "REPORTS"])).run(),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("redactor: runs on the body for a hidden caller, the admin keeps the value", async () => {
    await expect(run("mixed", UserRole.OPERATOR, hidden()).run()).resolves.toEqual({
      amount: null,
      costVisible: false,
    });
    await expect(run("mixed", UserRole.TENANT_ADMIN, hidden()).run()).resolves.toEqual({
      amount: 5,
    });
  });

  it("a handler without the decorator costs no deny-list read and no body change", async () => {
    const prisma = hidden();
    await expect(run("plain", UserRole.OPERATOR, prisma).run()).resolves.toEqual({ amount: 5 });
    expect(prisma.user.findFirst).not.toHaveBeenCalled();
  });

  it("the deny list is read once per request across interceptor and costVisibleFor", async () => {
    const prisma = hidden();
    const user = principal(UserRole.OPERATOR);
    const { run: go } = throughCostRead(
      Fake,
      "mixed",
      user,
      prisma,
      jest.fn().mockReturnValue(of({ amount: 5 })),
    );
    await go();
    await costVisibleFor(prisma as never, user);
    await costVisibleFor(prisma as never, user);
    expect(prisma.user.findFirst).toHaveBeenCalledTimes(1);
  });

  it("an unreadable deny list refuses (403), never 500 and never shows cost", async () => {
    const prisma = { user: { findFirst: jest.fn().mockRejectedValue(new Error("db down")) } };
    await expect(run("refused", UserRole.OPERATOR, prisma).run()).rejects.toMatchObject({
      status: 403,
    });
    await expect(run("either", UserRole.OPERATOR, prisma).run()).rejects.toMatchObject({
      status: 403,
    });
    await expect(run("mixed", UserRole.OPERATOR, prisma).run()).resolves.toEqual({
      amount: null,
      costVisible: false,
    });
  });

  it("a failed read is not cached for the request", async () => {
    const prisma = { user: { findFirst: jest.fn().mockRejectedValueOnce(new Error("x")) } };
    const user = principal(UserRole.OPERATOR);
    await expect(costVisibleFor(prisma as never, user)).resolves.toBe(false);
    prisma.user.findFirst.mockResolvedValue({ deniedPermissionGroups: [], permissionsVersion: 1 });
    await expect(costVisibleFor(prisma as never, user)).resolves.toBe(true);
  });
});
