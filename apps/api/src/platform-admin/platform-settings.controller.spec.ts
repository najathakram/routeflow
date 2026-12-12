/**
 * W-1954 A5-api: the back office writes a business's policy setting through one reviewable route:
 * PUT platform-admin/tenants/:id/settings/:key. Reason required (400), `expected` compare-and-set, dry run, kind "platform".
 */
import "reflect-metadata";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { GUARDS_METADATA } from "@nestjs/common/constants";
import { PlatformSettingsController, SetPlatformSettingDto } from "./platform-settings.controller";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { SuperAdminGuard } from "../tenant/super-admin.guard";
import { PLATFORM_SCOPED_KEY } from "../tenant/platform-scoped.decorator";

const admin = { sub: "admin-1", name: "Admin", tenantId: null, role: "SUPER_ADMIN" } as any;

function make() {
  const policies = {
    set: jest.fn(async () => ({ id: "row-1", key: "orders.driverAtDoorEdit" })),
    previewSet: jest.fn(async () => ({
      before: "amend",
      after: "replace",
      unchanged: false,
      confirm: "none",
      lines: [{ key: "orders.driverAtDoorEdit", from: "amend", to: "replace" }],
      expectedHash: "h1",
    })),
  } as any;
  const prisma = { tenant: { findUnique: jest.fn(async () => ({ id: "t-acme" })) } } as any;
  return { c: new PlatformSettingsController(policies, prisma), policies, prisma };
}

const dto = (extra: Record<string, unknown> = {}) =>
  ({ value: "replace", reason: "Pilot asked for it", ...extra }) as any;

describe("A5-api: platform settings write", () => {
  it("is guarded like the other platform routes", () => {
    const guards = Reflect.getMetadata(GUARDS_METADATA, PlatformSettingsController) as unknown[];
    expect(guards).toEqual([JwtAuthGuard, SuperAdminGuard]);
    expect(Reflect.getMetadata(PLATFORM_SCOPED_KEY, PlatformSettingsController)).toBe(true);
  });

  it("a missing or blank reason is a 400", async () => {
    for (const reason of [undefined, "", "   "]) {
      const errs = await validate(plainToInstance(SetPlatformSettingDto, { value: "x", reason }));
      expect(errs.map((e) => e.property)).toContain("reason");
    }
  });

  it("writes as kind platform with the reason, the actor and `expected`", async () => {
    const { c, policies } = make();
    await c.set("t-acme", "orders.driverAtDoorEdit", dto({ expected: "h1" }), admin);
    expect(policies.set).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: "t-acme",
        key: "orders.driverAtDoorEdit",
        scopeType: "TENANT",
        reason: "Pilot asked for it",
        expected: "h1",
        actorKind: "platform",
        actor: expect.objectContaining({ id: "admin-1" }),
      }),
    );
  });

  it("a stale `expected` surfaces the service's 409 and the write is the service's refusal", async () => {
    const { c, policies } = make();
    policies.set.mockRejectedValueOnce(
      Object.assign(new Error("x"), {
        response: { code: "FEATURE_INPUTS_CHANGED", cause: "CHANGED" },
      }),
    );
    await expect(c.set("t-acme", "k", dto({ expected: "old" }), admin)).rejects.toMatchObject({
      response: { cause: "CHANGED" },
    });
  });

  it("an unknown business is a 404 TENANT_NOT_FOUND on the write and on the dry run", async () => {
    const { c, policies, prisma } = make();
    prisma.tenant.findUnique.mockResolvedValue(null);
    for (const extra of [{}, { dryRun: true }]) {
      await expect(c.set("nope", "k", dto(extra), admin)).rejects.toMatchObject({
        status: 404,
        response: { code: "TENANT_NOT_FOUND" },
      });
    }
    expect(policies.set).not.toHaveBeenCalled();
    expect(policies.previewSet).not.toHaveBeenCalled();
  });

  it("dryRun returns the preview and never calls set", async () => {
    const { c, policies } = make();
    const out: any = await c.set("t-acme", "orders.driverAtDoorEdit", dto({ dryRun: true }), admin);
    expect(out).toMatchObject({
      before: "amend",
      after: "replace",
      confirm: "none",
      expectedHash: "h1",
    });
    expect(policies.set).not.toHaveBeenCalled();
  });
});
