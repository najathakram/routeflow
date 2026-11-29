import "reflect-metadata";
import type { INestApplication } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Test } from "@nestjs/testing";
import { buildGlobalValidationPipe } from "../common/global-validation-pipe";
import { listenOnLoopback } from "../common/testing/listen-loopback";
import { AuditService } from "../audit/audit.service";
import { AppleOAuthService } from "../auth/apple-oauth.service";
import { AuthController } from "../auth/auth.controller";
import { AuthService } from "../auth/auth.service";
import { GoogleOAuthService } from "../auth/google-oauth.service";
import { LocalAuthGuard } from "../auth/guards/local-auth.guard";
import { StaffHandoffService } from "../auth/handoff/staff-handoff.service";
import { BuyerAuthController } from "./buyer-auth.controller";
import { BuyerAuthService } from "./buyer-auth.service";
import { BuyerHandoffService } from "./buyer-handoff.service";
import { BuyerJwtAuthGuard } from "./guards/buyer-jwt-auth.guard";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const request = require("supertest");

/**
 * B355 / SA-1419 S1 (R1, R2): the buyer httpOnly refresh cookie, over real HTTP so the Set-Cookie header and the
 * Origin check are the ones a browser meets. The services are mocked at the module boundary; the real controllers,
 * the real global validation pipe (whitelist + forbidNonWhitelisted) and the real cookie helper run.
 *
 *   R1  buyer login sets rf_buyer_refresh (httpOnly, Secure, SameSite=Lax, Path=/api/v1/buyer/auth); a buyer
 *       refresh by cookie alone gives 200.                                      Master: no cookie; 400.
 *   R2  refresh with the cookie and a foreign Origin: 403 ORIGIN_NOT_ALLOWED (master 200); the cookie with no
 *       Origin: 403; a body refresh with no cookie: 200 (the Expo mobile parity pin).
 */

const ALLOWED = "http://localhost:3001"; // a default CORS origin; the suite runs with NODE_ENV=test
const BUYER = { id: "b-1", email: "buyer@example.invalid", name: "B", hasPassword: true };

describe("buyer refresh cookie over HTTP (B355 S1)", () => {
  let app: INestApplication;
  const buyerAuth = {
    login: jest.fn(),
    register: jest.fn(),
    refresh: jest.fn(),
    logout: jest.fn(),
  };
  const staffAuth = { refresh: jest.fn(), login: jest.fn(), logout: jest.fn() };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [BuyerAuthController, AuthController],
      providers: [
        { provide: BuyerAuthService, useValue: buyerAuth },
        { provide: BuyerHandoffService, useValue: {} },
        { provide: AuthService, useValue: staffAuth },
        { provide: ConfigService, useValue: { get: () => undefined } },
        { provide: GoogleOAuthService, useValue: {} },
        { provide: AppleOAuthService, useValue: {} },
        { provide: StaffHandoffService, useValue: {} },
        { provide: AuditService, useValue: { log: jest.fn() } },
      ],
    })
      .overrideGuard(BuyerJwtAuthGuard)
      .useValue({
        canActivate: (ctx: {
          switchToHttp: () => { getRequest: () => { user?: Record<string, unknown> } };
        }) => {
          ctx.switchToHttp().getRequest().user = { sub: "b-1", buyerId: "b-1", tenantId: "t-1" };
          return true;
        },
      })
      .overrideGuard(LocalAuthGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.useGlobalPipes(buildGlobalValidationPipe());
    await listenOnLoopback(app);
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => {
    for (const m of [...Object.values(buyerAuth), ...Object.values(staffAuth)]) m.mockReset();
    buyerAuth.login.mockResolvedValue({
      accessToken: "A1",
      refreshToken: "BUYER_R1",
      buyer: BUYER,
    });
    buyerAuth.refresh.mockResolvedValue({
      accessToken: "A2",
      refreshToken: "BUYER_R2",
      buyer: BUYER,
    });
    buyerAuth.logout.mockResolvedValue({ message: "Logged out successfully" });
    staffAuth.refresh.mockResolvedValue({ accessToken: "S2", refreshToken: "STAFF_R2", user: {} });
  });

  const setCookies = (res: { headers: Record<string, unknown> }): string[] =>
    ([] as string[]).concat((res.headers["set-cookie"] as string[] | string | undefined) ?? []);

  describe("R1: login sets the cookie; refresh by cookie alone gives 200", () => {
    it("REG-B355 R1 login sets rf_buyer_refresh httpOnly, Secure, SameSite=Lax on /api/v1/buyer/auth, and the body keeps the token", async () => {
      const res = await request(app.getHttpServer())
        .post("/buyer/auth/login")
        .send({ email: "buyer@example.invalid", password: "Passw0rd!long" });

      expect(res.status).toBe(200);
      expect(res.body.refreshToken).toBe("BUYER_R1"); // dual mode: nothing removed from the body
      const cookie = setCookies(res).find((c) => c.startsWith("rf_buyer_refresh="));
      expect(cookie).toBeDefined();
      expect(cookie).toContain("rf_buyer_refresh=BUYER_R1");
      expect(cookie).toContain("HttpOnly");
      expect(cookie).toContain("Secure");
      expect(cookie).toContain("SameSite=Lax");
      expect(cookie).toContain("Path=/api/v1/buyer/auth");
    });

    it("REG-B355 R1 a buyer refresh with the cookie alone (empty body) and an allowed Origin gives 200 and rotates the cookie", async () => {
      const res = await request(app.getHttpServer())
        .post("/buyer/auth/refresh")
        .set("Cookie", "rf_buyer_refresh=BUYER_COOKIE_TOK")
        .set("Origin", ALLOWED)
        .send({});

      expect(res.status).toBe(200);
      expect(buyerAuth.refresh).toHaveBeenCalledWith("BUYER_COOKIE_TOK", expect.anything());
      expect(setCookies(res).some((c) => c.startsWith("rf_buyer_refresh=BUYER_R2"))).toBe(true);
    });

    it("logout clears the buyer cookie with the path it was set on", async () => {
      const res = await request(app.getHttpServer()).post("/buyer/auth/logout").send({});

      expect(res.status).toBe(200);
      const cleared = setCookies(res).find((c) => c.startsWith("rf_buyer_refresh="));
      expect(cleared).toContain("Path=/api/v1/buyer/auth");
      expect(cleared).toMatch(/Expires=Thu, 01 Jan 1970/);
    });
  });

  describe("R2: a cookie refresh needs an allow-listed Origin; a body refresh does not", () => {
    it("REG-B355 R2 the cookie with a foreign Origin is refused 403 ORIGIN_NOT_ALLOWED and nothing is rotated", async () => {
      const res = await request(app.getHttpServer())
        .post("/buyer/auth/refresh")
        .set("Cookie", "rf_buyer_refresh=BUYER_COOKIE_TOK")
        .set("Origin", "https://evil.example")
        .send({});

      expect(res.status).toBe(403);
      expect(res.body.code).toBe("ORIGIN_NOT_ALLOWED");
      expect(buyerAuth.refresh).not.toHaveBeenCalled();
    });

    it("REG-B355 R2 the cookie with no Origin is refused 403", async () => {
      const res = await request(app.getHttpServer())
        .post("/buyer/auth/refresh")
        .set("Cookie", "rf_buyer_refresh=BUYER_COOKIE_TOK")
        .send({});

      expect(res.status).toBe(403);
      expect(res.body.code).toBe("ORIGIN_NOT_ALLOWED");
      expect(buyerAuth.refresh).not.toHaveBeenCalled();
    });

    it("pin (mobile parity): a body refresh with no cookie and no Origin still gives 200", async () => {
      const res = await request(app.getHttpServer())
        .post("/buyer/auth/refresh")
        .send({ refreshToken: "BODY_TOK" });

      expect(res.status).toBe(200);
      expect(buyerAuth.refresh).toHaveBeenCalledWith("BODY_TOK", expect.anything());
    });

    it("a refresh with neither cookie nor body token is 401", async () => {
      const res = await request(app.getHttpServer()).post("/buyer/auth/refresh").send({});

      expect(res.status).toBe(401);
      expect(buyerAuth.refresh).not.toHaveBeenCalled();
    });

    it("the staff realm shares the rule: the rf_refresh cookie with a foreign Origin is refused, the body token is not", async () => {
      const refused = await request(app.getHttpServer())
        .post("/auth/refresh")
        .set("Cookie", "rf_refresh=STAFF_COOKIE_TOK")
        .set("Origin", "https://evil.example")
        .send({});
      expect(refused.status).toBe(403);
      expect(refused.body.code).toBe("ORIGIN_NOT_ALLOWED");
      expect(staffAuth.refresh).not.toHaveBeenCalled();

      const allowed = await request(app.getHttpServer())
        .post("/auth/refresh")
        .set("Cookie", "rf_refresh=STAFF_COOKIE_TOK")
        .set("Origin", ALLOWED)
        .send({});
      expect(allowed.status).toBe(200);

      const mobile = await request(app.getHttpServer())
        .post("/auth/refresh")
        .send({ refreshToken: "STAFF_BODY_TOK" });
      expect(mobile.status).toBe(200);
      expect(staffAuth.refresh).toHaveBeenLastCalledWith("STAFF_BODY_TOK", expect.anything());
    });
  });
});
