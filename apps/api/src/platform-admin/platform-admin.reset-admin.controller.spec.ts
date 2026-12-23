import "reflect-metadata";
import { BadRequestException, RequestMethod } from "@nestjs/common";
import { HTTP_CODE_METADATA, METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import { buildGlobalValidationPipe } from "../common/global-validation-pipe";
import { ResendSignupEmailDto } from "./dto/resend-signup-email.dto";
import { ResetAdminPasswordDto } from "./dto/reset-admin-password.dto";
import { PlatformAdminController } from "./platform-admin.controller";

/**
 * W-2442: the wiring of the super admin's reset route. The service rules are in platform-admin.service.spec.ts.
 * The DTO cases go through the SAME global pipe main.ts installs.
 */
const handler = PlatformAdminController.prototype.resetAdminPassword;
const pipe = buildGlobalValidationPipe();
const run = (b: unknown) =>
  pipe.transform(b, {
    type: "body",
    metatype: ResetAdminPasswordDto,
  }) as Promise<ResetAdminPasswordDto>;

describe("POST platform-admin/tenants/:id/reset-admin-password", () => {
  it("is a 200 POST on the pinned path", () => {
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe("tenants/:id/reset-admin-password");
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(RequestMethod.POST);
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, handler)).toBe(200);
  });

  it("allows 5 resets per 15 minutes", () => {
    expect(Reflect.getMetadata("THROTTLER:LIMITdefault", handler)).toBe(5);
    expect(Reflect.getMetadata("THROTTLER:TTLdefault", handler)).toBe(900_000);
  });

  it("hands the body's userId to the service, and none when no body is posted", () => {
    const svc = { resetTenantAdminPassword: jest.fn().mockResolvedValue({}) };
    const controller = new (PlatformAdminController as any)(svc);
    controller.resetAdminPassword("t1", { sub: "sa1" }, { userId: "u1" });
    controller.resetAdminPassword("t1", { sub: "sa1" }, undefined);
    controller.resetAdminPassword("t1", { sub: "sa1" }, {});
    expect(svc.resetTenantAdminPassword.mock.calls).toEqual([
      ["t1", "sa1", "u1"],
      ["t1", "sa1", undefined],
      ["t1", "sa1", undefined],
    ]);
  });

  it("letIn reaches the service only when it is asked for, and must be a boolean", async () => {
    const svc = { resetTenantAdminPassword: jest.fn().mockResolvedValue({}) };
    const controller = new (PlatformAdminController as any)(svc);
    controller.resetAdminPassword("t1", { sub: "sa1" }, await run({ userId: "u1", letIn: true }));
    expect(svc.resetTenantAdminPassword).toHaveBeenCalledWith("t1", "sa1", "u1", true);
    await expect(run({ letIn: "yes" })).rejects.toBeInstanceOf(BadRequestException);
  });

  it("the body is optional: an empty object passes the pipe, a userId passes", async () => {
    await expect(run({})).resolves.toBeInstanceOf(ResetAdminPasswordDto);
    await expect(run({ userId: "6f9619ff-8b86-4011-b42d-00c04fc964ff" })).resolves.toMatchObject({
      userId: "6f9619ff-8b86-4011-b42d-00c04fc964ff",
    });
  });

  it.each([[{ userId: "" }], [{ userId: 12 }], [{ userId: "x".repeat(65) }], [{ extra: 1 }]])(
    "refuses %j",
    async (body) => {
      await expect(run(body)).rejects.toBeInstanceOf(BadRequestException);
    },
  );
});

describe("POST platform-admin/tenants/:id/resend-signup-email (W-2918)", () => {
  const resend = PlatformAdminController.prototype.resendSignupEmail;

  it("is a 200 POST on the pinned path, 5 per 15 minutes like the reset", () => {
    expect(Reflect.getMetadata(PATH_METADATA, resend)).toBe("tenants/:id/resend-signup-email");
    expect(Reflect.getMetadata(METHOD_METADATA, resend)).toBe(RequestMethod.POST);
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, resend)).toBe(200);
    expect(Reflect.getMetadata("THROTTLER:LIMITdefault", resend)).toBe(5);
    expect(Reflect.getMetadata("THROTTLER:TTLdefault", resend)).toBe(900_000);
  });

  it("needs a userId", async () => {
    const meta = { type: "body" as const, metatype: ResendSignupEmailDto };
    await expect(pipe.transform({}, meta)).rejects.toBeInstanceOf(BadRequestException);
    await expect(pipe.transform({ userId: "u1" }, meta)).resolves.toEqual({ userId: "u1" });
  });

  it.each([
    [
      { sent: true, emailTo: "j***@acme.example" },
      { userId: "u1", sent: true },
    ],
    [
      { sent: false, reason: "not-delivered" },
      { userId: "u1", sent: false, reason: "not-delivered" },
    ],
  ])("answers %j and writes one audit row without the address", async (answer, meta) => {
    const svc = { recordAdminAction: jest.fn().mockResolvedValue(undefined) };
    const tenants = { resendSignupEmail: jest.fn().mockResolvedValue(answer) };
    const controller = Object.assign(Object.create(PlatformAdminController.prototype), {
      svc,
      tenants,
    });
    await expect(
      controller.resendSignupEmail("t1", { sub: "sa1" }, { userId: "u1" }),
    ).resolves.toEqual(answer);
    expect(tenants.resendSignupEmail).toHaveBeenCalledWith("t1", "u1");
    expect(svc.recordAdminAction.mock.calls).toEqual([
      ["t1", "sa1", "TENANT_SIGNUP_EMAIL_RESENT", meta],
    ]);
  });
});
