import { Test, TestingModule } from "@nestjs/testing";
import { ConfigService } from "@nestjs/config";
import { JwtService } from "@nestjs/jwt";
import { getQueueToken } from "@nestjs/bull";
import { BadRequestException, ConflictException } from "@nestjs/common";
import { TenantsService } from "./tenants.service";
import { PrismaService } from "../prisma/prisma.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { EncryptionService } from "../common/encryption.service";
import { StorageService } from "../storage/storage.service";
import { EmailService } from "../email/email.service";
import { OwnerAlertService } from "../email/owner-alert.service";
import { BRAND } from "../common/brand";

/**
 * Repro-first coverage for the self-service tenant signup email-honesty bug:
 * `TenantsService.register()`/`resendVerification()` used to `await
 * this.email.send(...)` inside a bare `try { ... } catch { /* best-effort *\/ }`
 * and never looked at the result. EmailService.send() is documented to never
 * throw for a delivery failure — it returns `{delivered: false, ...}` instead
 * — so a real failure (RESEND_API_KEY unset, Resend rejection, tenant SMTP
 * unreachable) was invisible everywhere: not logged, not returned to the
 * caller, not surfaced to the frontend. The self-registered admin's User row
 * stayed `status: INACTIVE` forever with zero signal, while
 * PlatformAdminService.createTenant() sets `status: ACTIVE` immediately —
 * which is exactly why "signup from super admin works" but self-service
 * signup silently didn't. This file did not exist before this fix (the
 * self-service registration path had zero test coverage).
 */
describe("TenantsService", () => {
  let service: TenantsService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let email: { send: jest.Mock };
  let queue: { add: jest.Mock };
  let ownerAlerts: { verificationMailFailed: jest.Mock };

  const REGISTER_DTO = {
    slug: "acme-distribution",
    businessName: "Acme Distribution",
    adminEmail: "owner@acme.example",
    adminUsername: "acme_admin",
    adminPassword: "Sup3rSecret!",
  };

  beforeEach(async () => {
    prisma = createMockPrisma();
    // Nobody else exists yet — slug/username both free.
    (prisma.tenant.findUnique as jest.Mock).mockResolvedValue(null);
    (prisma.user.findFirst as jest.Mock).mockResolvedValue(null);
    // createMockPrisma()'s generic `create` default resolves `{}` regardless
    // of input — echo the write back (id + given fields) like real Prisma
    // does, since register()'s result shape depends on what tenant.create /
    // user.create returned.
    let tenantSeq = 0;
    (prisma.tenant.create as jest.Mock).mockImplementation(({ data }: any) => ({
      id: `tenant-${++tenantSeq}`,
      ...data,
    }));
    let userSeq = 0;
    (prisma.user.create as jest.Mock).mockImplementation(({ data }: any) => ({
      id: `user-${++userSeq}`,
      ...data,
    }));
    // B556: register() now creates a TenantSubscription row (with a resolved planKey)
    // alongside the tenant — createMockPrisma() doesn't model this table by default, and its
    // default $transaction mock closes over the model set from BEFORE this ad-hoc addition, so
    // the transaction callback's `tx` needs its own override to see it (same pattern as
    // platform-admin.service.spec.ts).
    (prisma as any).tenantSubscription = { create: jest.fn().mockResolvedValue({}) };
    (prisma.$transaction as jest.Mock).mockImplementation((fn: any) =>
      fn({ ...prisma, tenantSubscription: (prisma as any).tenantSubscription }),
    );

    email = { send: jest.fn() };
    queue = { add: jest.fn().mockResolvedValue({}) };
    ownerAlerts = { verificationMailFailed: jest.fn().mockResolvedValue(undefined) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TenantsService,
        { provide: PrismaService, useValue: prisma },
        { provide: EncryptionService, useValue: {} },
        { provide: StorageService, useValue: {} },
        { provide: EmailService, useValue: email },
        { provide: getQueueToken("signup-mail"), useValue: queue },
        { provide: OwnerAlertService, useValue: ownerAlerts },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string) => {
              if (key === "WEB_URL") return "https://app.test";
              if (key === "jwt.secret") return "test-jwt-secret-0123456789-abcdefghijklmnop";
              return undefined;
            }),
          },
        },
        { provide: JwtService, useValue: { sign: jest.fn().mockReturnValue("mock.jwt.token") } },
      ],
    }).compile();

    service = module.get<TenantsService>(TenantsService);
  });

  describe("register", () => {
    it("creates the tenant+user and reports emailSent:true when delivery succeeds", async () => {
      email.send.mockResolvedValue({ delivered: true, transport: "resend", id: "msg-1" });

      const result = await service.register(REGISTER_DTO);

      expect(result.tenant.slug).toBe("acme-distribution");
      expect(result.user.email).toBe("owner@acme.example");
      expect(result.emailSent).toBe(true);
      expect(email.send).toHaveBeenCalledWith(
        expect.objectContaining({ to: "owner@acme.example", senderClass: "platform" }),
      );
    });

    // W2 B2 (COPY.md 2m): the mail carries the Workspace ID and the sign-in address, because sign-in
    // asks for the ID typed and no other screen or mail shows it.
    describe("verification mail words (W2 B2)", () => {
      const sentHtml = () => (email.send.mock.calls[0][0] as { html: string }).html;
      const sentText = () =>
        sentHtml()
          .replace(/<[^>]+>/g, "")
          .replace(/\s+/g, " ");

      beforeEach(() => email.send.mockResolvedValue({ delivered: true, transport: "resend" }));

      // W-1163: the branded layout, a short link text (never the token URL), and a text part.
      it("is the branded layout with a matching text part and no token URL as visible text", async () => {
        await service.register(REGISTER_DTO);
        const sent = email.send.mock.calls[0][0] as { html: string; text: string };
        expect(sentHtml()).toContain('data-rf-layout="v1"');
        expect(sentHtml().replace(/<[^>]+>/g, "")).not.toContain("token=");
        expect(sent.text).toContain("Verify my email: https://app.test/verify-email?token=");
      });

      it("carries the Workspace ID and the sign-in address", async () => {
        await service.register(REGISTER_DTO);
        expect(sentText()).toContain(
          "Save this for later. To sign in, go to https://app.test/login and enter your Workspace ID: acme-distribution.",
        );
      });

      it("uses COPY.md 2m's sentence, drops the Hi {username} line and sentence-cases the button", async () => {
        await service.register(REGISTER_DTO);
        expect(sentText()).toContain(
          `Thanks for signing up. Verify your email to open your 14-day ${BRAND.name} free trial for`,
        );
        expect(sentText()).not.toMatch(/Hi \S+,/);
        expect(sentHtml()).toContain(">Verify my email</a>");
        expect(sentHtml()).not.toContain("Verify My Email");
      });
    });

    it("still creates the account but reports emailSent:false when delivery fails — THE BUG: this used to be silently discarded", async () => {
      email.send.mockResolvedValue({
        delivered: false,
        transport: "none",
        error: "RESEND_API_KEY not configured",
      });
      const loggerErrorSpy = jest.spyOn((service as any).logger, "error");

      const result = await service.register(REGISTER_DTO);

      // Registration must not fail over a mail-transport problem — the account
      // row is already committed.
      expect(result.tenant.slug).toBe("acme-distribution");
      // The honest signal that used to not exist at all.
      expect(result.emailSent).toBe(false);
      // And it must be loud server-side, not merely swallowed.
      expect(loggerErrorSpy).toHaveBeenCalledWith(expect.stringContaining("NOT delivered"));
    });

    it("W1 (COPY 2q): a verification mail that did not go out, or threw, tells the owner; one that went out does not", async () => {
      email.send.mockResolvedValue({ delivered: true, transport: "resend" });
      await service.register(REGISTER_DTO);
      expect(ownerAlerts.verificationMailFailed).not.toHaveBeenCalled();

      email.send.mockResolvedValue({ delivered: false, transport: "none", error: "no key" });
      (prisma.tenant.findUnique as jest.Mock).mockResolvedValue(null);
      await service.register(REGISTER_DTO);
      expect(ownerAlerts.verificationMailFailed).toHaveBeenCalledTimes(1);
      expect(ownerAlerts.verificationMailFailed).toHaveBeenCalledWith(
        expect.stringMatching(/^tenant-/),
        REGISTER_DTO.adminEmail,
      );

      email.send.mockRejectedValue(new Error("ECONNREFUSED"));
      await service.register(REGISTER_DTO);
      expect(ownerAlerts.verificationMailFailed).toHaveBeenCalledTimes(2);
    });

    it("reports emailSent:false and logs when EmailService.send itself throws", async () => {
      email.send.mockRejectedValue(new Error("ECONNREFUSED"));
      const loggerErrorSpy = jest.spyOn((service as any).logger, "error");

      const result = await service.register(REGISTER_DTO);

      expect(result.tenant.slug).toBe("acme-distribution");
      expect(result.emailSent).toBe(false);
      expect(loggerErrorSpy).toHaveBeenCalledWith(expect.stringContaining("ECONNREFUSED"));
    });

    // Row 195: the test-tenant slug patterns are reserved; a real signup can never land on one.
    it.each(["qa-foods", "e2e-run-1", "ux-audit-7", "test", "e2e-routeflow", "routeflow-demo"])(
      "row 195 refuses the reserved test slug %s with a neutral 400 and writes nothing",
      async (slug) => {
        const err = await service.register({ ...REGISTER_DTO, slug }).catch((e) => e);
        expect(err).toBeInstanceOf(BadRequestException);
        expect(err.message).toMatch(/not available/);
        expect(prisma.tenant.findUnique).not.toHaveBeenCalled();
        expect(prisma.tenant.create).not.toHaveBeenCalled();
        expect(email.send).not.toHaveBeenCalled();
      },
    );

    it("row 195 the availability check reports a reserved test slug as unavailable", async () => {
      await expect(service.isSlugAvailable("qa-foods")).resolves.toBe(false);
      expect(prisma.tenant.findUnique).not.toHaveBeenCalled();
    });

    it("rejects a taken slug before touching email", async () => {
      (prisma.tenant.findUnique as jest.Mock).mockResolvedValue({ id: "existing" });
      await expect(service.register(REGISTER_DTO)).rejects.toBeInstanceOf(ConflictException);
      expect(email.send).not.toHaveBeenCalled();
    });

    // B556: this used to create ONLY the Tenant row (plan: "STARTER") with no matching
    // TenantSubscription — MrrService.computeOverview() gates MRR on
    // TenantSubscription.planKey, not Tenant.plan, so a tenant that later gets activated
    // without ever passing through the "Change Plan" admin action would show a real plan on
    // its Tenant.plan badge while contributing exactly $0 to MRR forever. Repro-first: this
    // assertion fails against the pre-fix register(), which never touches
    // tx.tenantSubscription at all.
    it("B556 creates a TenantSubscription row with planKey resolved from the STARTER default, alongside the tenant", async () => {
      email.send.mockResolvedValue({ delivered: true, transport: "resend" });

      await service.register(REGISTER_DTO);

      expect((prisma as any).tenantSubscription.create).toHaveBeenCalledWith({
        data: {
          tenantId: expect.stringMatching(/^tenant-/),
          currentPlan: "STARTER",
          planKey: "STARTER",
        },
      });
    });

    // W1: the first question starts open, in the same transaction as the tenant, and only for a public sign-up.
    describe("first-question marker (W1)", () => {
      beforeEach(() => email.send.mockResolvedValue({ delivered: true, transport: "resend" }));

      it("writes signup.firstRun = pending for the new tenant inside the register transaction", async () => {
        await service.register(REGISTER_DTO);
        const create = (prisma as any).systemConfig.create as jest.Mock;
        expect(create).toHaveBeenCalledTimes(1);
        expect(create).toHaveBeenCalledWith({
          data: {
            tenantId: expect.stringMatching(/^tenant-/),
            key: "signup.firstRun",
            value: "pending",
          },
        });
      });

      it("writes no marker when the sign-up is refused (a taken slug)", async () => {
        (prisma.tenant.findUnique as jest.Mock).mockResolvedValue({ id: "other" });
        await expect(service.register(REGISTER_DTO)).rejects.toThrow();
        expect((prisma as any).systemConfig.create).not.toHaveBeenCalled();
      });
    });

    // B1660 PR-3d (R-1617, owner ~15:35Z "New ON, existing OFF"): a new business starts with "Automatically apply credits" ON.
    describe("automatic credit apply default (R-1617)", () => {
      it("T7: a public sign-up creates its TenantConfig with creditAutoApplyOnSend true", async () => {
        email.send.mockResolvedValue({ delivered: true, transport: "resend" });
        await service.register(REGISTER_DTO);
        const data = ((prisma as any).tenantConfig.create as jest.Mock).mock.calls[0][0].data;
        expect(data.creditAutoApplyOnSend).toBe(true);
      });
    });

    // SA-738: signup never relies on the column default; the zone is always written explicitly.
    describe("timezone (SA-738)", () => {
      const configCreate = () => (prisma as any).tenantConfig.create as jest.Mock;
      beforeEach(() => email.send.mockResolvedValue({ delivered: true, transport: "resend" }));

      it("stores UTC when the signup sends no zone", async () => {
        await service.register(REGISTER_DTO);
        expect(configCreate().mock.calls[0][0].data.timezone).toBe("UTC");
      });

      it("stores the zone the signup sent", async () => {
        await service.register({ ...REGISTER_DTO, timezone: "America/Chicago" });
        expect(configCreate().mock.calls[0][0].data.timezone).toBe("America/Chicago");
      });

      it("rejects an unknown zone with 400 INVALID_TIME_ZONE and writes nothing", async () => {
        const err: any = await service
          .register({ ...REGISTER_DTO, timezone: "Mars/Base" })
          .catch((e) => e);
        expect(err).toBeInstanceOf(BadRequestException);
        expect(err.getResponse()).toMatchObject({ code: "INVALID_TIME_ZONE" });
        expect(prisma.tenant.create).not.toHaveBeenCalled();
      });
    });
    it("creates the admin user as INACTIVE regardless of email outcome (gates login until verified)", async () => {
      email.send.mockResolvedValue({ delivered: true, transport: "resend" });
      await service.register(REGISTER_DTO);
      const createCall = (prisma.user.create as jest.Mock).mock.calls[0][0];
      expect(createCall.data.status).toBe("INACTIVE");
    });

    it("W-2918b: stores the address in small letters, and checks and mails that same spelling", async () => {
      email.send.mockResolvedValue({ delivered: true, transport: "resend" });
      await service.register({ ...REGISTER_DTO, adminEmail: "Owner@Acme.example" });
      const create = (prisma.user.create as jest.Mock).mock.calls[0][0];
      expect(create.data.email).toBe("owner@acme.example");
      const check = (prisma.user.findFirst as jest.Mock).mock.calls[0][0];
      expect(check.where.OR[0]).toEqual({ email: "owner@acme.example" });
    });

    it("W-2918b: a first mail that didn't go out doesn't hold back Send it again, and never fails the sign-up", async () => {
      email.send.mockResolvedValue({ delivered: false, transport: "none" });
      const sql = prisma.$executeRaw as jest.Mock;
      sql.mockImplementation(async (parts: string[]) => {
        if (parts[0].includes(`SET "createdAt"`)) throw new Error("database busy");
        return 1;
      });
      expect((await service.register(REGISTER_DTO)).emailSent).toBe(false);
      expect(sql.mock.calls.filter((c) => c[0][0].includes(`SET "createdAt"`))).toHaveLength(1);
    });

    it("B448: writes the live sign-up link row inside the register transaction, and the mailed JWT carries its id", async () => {
      email.send.mockResolvedValue({ delivered: true, transport: "resend" });
      const jwt = (service as any).jwt as { sign: jest.Mock };
      await service.register(REGISTER_DTO);
      const sql = (prisma.$executeRaw as jest.Mock).mock.calls.map((c) => c[0].join("?"));
      expect(
        sql.some((q: string) => q.startsWith(`INSERT INTO "UserEmailVerificationToken"`)),
      ).toBe(true);
      // one register transaction carries the tenant, the account and the link row
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      const claims = jwt.sign.mock.calls[0][0];
      expect(claims).toEqual(
        expect.objectContaining({ type: "email_verify", jti: expect.any(String) }),
      );
    });
  });

  describe("resendVerification (queued so the reply is the same for every request)", () => {
    const PENDING = {
      id: "user-1",
      email: "owner@acme.example",
      username: "acme_admin",
      status: "INACTIVE",
      role: "TENANT_ADMIN",
      lastLoginAt: null,
      deletedAt: null,
      tenant: { id: "tenant-1", name: "Acme Distribution", slug: "acme-distribution" },
    };

    it("R9-3 a pending sign-up: one resend-verification job, no database call, no email sent", async () => {
      (prisma.user.findFirst as jest.Mock).mockResolvedValue(PENDING);
      (prisma.user.findFirst as jest.Mock).mockClear();

      const sent = await service.resendVerification("owner@acme.example");

      expect(sent).toBe(true);
      expect(queue.add).toHaveBeenCalledTimes(1);
      expect(queue.add.mock.calls[0]![0]).toBe("resend-verification");
      expect(queue.add.mock.calls[0]![2]).toEqual({
        attempts: 1,
        removeOnComplete: true,
        removeOnFail: true,
      });
      for (const fn of [prisma.user.findFirst, prisma.user.findUnique, prisma.$transaction]) {
        expect(fn).not.toHaveBeenCalled();
      }
      expect(email.send).not.toHaveBeenCalled();
    });

    it("R9-3 an unknown address: one resend-verification job, no database call, returns true", async () => {
      (prisma.user.findFirst as jest.Mock).mockResolvedValue(null);
      (prisma.user.findFirst as jest.Mock).mockClear();

      const sent = await service.resendVerification("nobody@nowhere.example");

      expect(sent).toBe(true);
      expect(queue.add).toHaveBeenCalledTimes(1);
      expect(queue.add.mock.calls[0]![0]).toBe("resend-verification");
      for (const fn of [prisma.user.findFirst, prisma.user.findUnique, prisma.$transaction]) {
        expect(fn).not.toHaveBeenCalled();
      }
      expect(email.send).not.toHaveBeenCalled();
    });

    it.each([
      ["an object", { $ne: "" }],
      ["a 5,000-character string", "a".repeat(5000)],
    ])(
      "queues one job whose email is a short string when the body holds %s",
      async (_label, value) => {
        const sent = await service.resendVerification(value as unknown as string);

        expect(sent).toBe(true);
        expect(queue.add).toHaveBeenCalledTimes(1);
        const queued = (queue.add.mock.calls[0]![1] as { email: unknown }).email;
        expect(typeof queued).toBe("string");
        expect((queued as string).length).toBeLessThanOrEqual(320);
      },
    );

    it("R9-5 the job data holds exactly the request's email and no token-shaped field", async () => {
      await service.resendVerification("Owner@Acme.example");

      expect(queue.add.mock.calls[0]![1]).toEqual({ email: "Owner@Acme.example" });
    });

    it("R9-4 a queue error still returns true, with one log line and no address", async () => {
      queue.add.mockRejectedValue(new Error("redis down for owner@acme.example"));
      const errorSpy = jest.spyOn((service as any).logger, "error");

      const sent = await service.resendVerification("owner@acme.example");

      expect(sent).toBe(true);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(String(errorSpy.mock.calls[0]![0])).not.toContain("owner@acme.example");
    });
  });

  describe("sendVerificationAgain", () => {
    const PENDING_USER = {
      id: "user-1",
      email: "owner@acme.example",
      username: "acme_admin",
      status: "INACTIVE",
      role: "TENANT_ADMIN",
      lastLoginAt: null,
      createdAt: new Date("2026-10-01T00:00:00Z"),
      deletedAt: null,
      tenant: { id: "tenant-1", name: "Acme Distribution", slug: "acme-distribution" },
    };

    beforeEach(() => {
      (prisma.refreshToken.count as jest.Mock).mockResolvedValue(0);
      // B448: a pending sign-up holds one live link row; the resend re-reads the locked account row.
      (prisma.userEmailVerificationToken.count as jest.Mock).mockImplementation(
        async ({ where }) => (where.createdAt ? 0 : 1), // none of them recent
      );
      (prisma.user.findUnique as jest.Mock).mockResolvedValue(PENDING_USER);
    });

    it("returns true and dispatches the email for a real pending account", async () => {
      (prisma.user.findMany as jest.Mock).mockResolvedValue([PENDING_USER]);
      email.send.mockResolvedValue({ delivered: true, transport: "resend" });

      const sent = await service.sendVerificationAgain("owner@acme.example");

      expect(sent).toBe(true);
      expect(email.send).toHaveBeenCalledWith(
        // W-1464: the resend names the account's business so the mail wall can hold it.
        expect.objectContaining({
          to: "owner@acme.example",
          senderClass: "platform",
          tenantId: "tenant-1",
        }),
      );
    });

    it("W2 B2: the resend mail carries the Workspace ID and the sign-in address too", async () => {
      (prisma.user.findMany as jest.Mock).mockResolvedValue([PENDING_USER]);
      email.send.mockResolvedValue({ delivered: true, transport: "resend" });

      await service.sendVerificationAgain("owner@acme.example");

      const html = (email.send.mock.calls[0][0] as { html: string }).html;
      const text = html.replace(/<[^>]+>/g, "").replace(/\s+/g, " ");
      expect(text).toContain(
        "Save this for later. To sign in, go to https://app.test/login and enter your Workspace ID: acme-distribution.",
      );
      // W-1163: the resend wears the same layout and keeps its token out of the visible text.
      expect(html).toContain('data-rf-layout="v1"');
      expect(text).not.toContain("token=");
      expect((email.send.mock.calls[0][0] as { text: string }).text).toContain(
        "/verify-email?token=",
      );
    });

    it("returns false without calling email.send for a non-existent/already-verified address (enumeration-safe)", async () => {
      (prisma.user.findMany as jest.Mock).mockResolvedValue([]);
      const sent = await service.sendVerificationAgain("nobody@nowhere.example");
      expect(sent).toBe(false);
      expect(email.send).not.toHaveBeenCalled();
    });

    it("returns false and logs when delivery fails for a real pending account — previously silent", async () => {
      (prisma.user.findMany as jest.Mock).mockResolvedValue([PENDING_USER]);
      email.send.mockResolvedValue({ delivered: false, transport: "none", error: "no transport" });
      const loggerErrorSpy = jest.spyOn((service as any).logger, "error");

      const sent = await service.sendVerificationAgain("owner@acme.example");

      expect(sent).toBe(false);
      expect(loggerErrorSpy).toHaveBeenCalledWith(expect.stringContaining("NOT delivered"));
    });
  });

  // B956: the tenant name is mirrored into a Customer row (tenant-mirror) and printed on buyer
  // documents, so signup and the branding edit refuse a formula-led name like the customer DTOs.
  describe("business name guard (B956)", () => {
    it("register refuses a formula-led businessName with a readable 400 and writes nothing", async () => {
      const err = await service
        .register({ ...REGISTER_DTO, businessName: "=HYPERLINK(1)" })
        .catch((e) => e);
      expect(err).toBeInstanceOf(BadRequestException);
      expect(err.getResponse()).toMatchObject({
        code: "TEXT_CELL_FORMULA_LEAD",
        field: "businessName",
      });
      expect(prisma.tenant.create).not.toHaveBeenCalled();
    });

    it("updateBranding refuses a CHANGED formula-led name; an unchanged legacy one passes", async () => {
      (prisma.tenantConfig.findFirst as jest.Mock).mockResolvedValue({
        tenantId: "t1",
        businessName: "=LEGACY",
        primaryColor: null,
        logoKey: null,
      });
      (prisma.tenantConfig.update as jest.Mock).mockResolvedValue({ logoKey: null });
      await expect(service.updateBranding("t1", { businessName: "@NEW" })).rejects.toThrow(
        BadRequestException,
      );
      expect(prisma.tenantConfig.update).not.toHaveBeenCalled();
      await expect(
        service.updateBranding("t1", { businessName: "=LEGACY", primaryColor: "#FFF" }),
      ).resolves.toBeDefined();
    });
  });
});
