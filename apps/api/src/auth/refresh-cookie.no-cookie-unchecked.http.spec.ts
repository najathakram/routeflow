import "reflect-metadata";
import type { INestApplication } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Test } from "@nestjs/testing";
import { buildGlobalValidationPipe } from "../common/global-validation-pipe";
import { listenOnLoopback } from "../common/testing/listen-loopback";
import { AuditService } from "../audit/audit.service";
import { BuyerAuthController } from "../buyer/buyer-auth.controller";
import { BuyerAuthService } from "../buyer/buyer-auth.service";
import { BuyerHandoffService } from "../buyer/buyer-handoff.service";
import { BuyerJwtAuthGuard } from "../buyer/guards/buyer-jwt-auth.guard";
import { AppleOAuthService } from "./apple-oauth.service";
import { AuthController } from "./auth.controller";
import { AuthService } from "./auth.service";
import { GoogleOAuthService } from "./google-oauth.service";
import { JwtAuthGuard } from "./guards/jwt-auth.guard";
import { LocalAuthGuard } from "./guards/local-auth.guard";
import { StaffHandoffService } from "./handoff/staff-handoff.service";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const request = require("supertest");

/**
 * B355 / SA-1419 S1 (SA-C pin): the Origin check guards the COOKIE, never the route. A request that carries no
 * refresh cookie is never Origin-checked, even with a foreign Origin, so a body-token client (Expo mobile, a
 * script) keeps working on every cookie-touching route of BOTH realms:
 *   staff  rf_refresh        refresh, logout, handoff/exchange
 *   buyer  rf_buyer_refresh  refresh, logout (and handoff/exchange)
 * Revert-probe: make `assertCookieOriginAllowed` run unconditionally (or on a route that has no cookie) and these
 * go 403.
 */

const FOREIGN = "https://evil.example";

describe("no refresh cookie: never Origin-checked, even with a foreign Origin (B355 S1)", () => {
  let app: INestApplication;
  const buyerAuth = { refresh: jest.fn(), logout: jest.fn() };
  const staffAuth = { refresh: jest.fn(), logout: jest.fn() };
  const staffHandoff = { exchange: jest.fn() };
  const buyerHandoff = { exchange: jest.fn() };

  beforeAll(async () => {
    const stamp =
      (user: Record<string, unknown>) =>
      (ctx: { switchToHttp: () => { getRequest: () => { user?: unknown } } }) => {
        ctx.switchToHttp().getRequest().user = user;
        return true;
      };
    const moduleRef = await Test.createTestingModule({
      controllers: [BuyerAuthController, AuthController],
      providers: [
        { provide: BuyerAuthService, useValue: buyerAuth },
        { provide: BuyerHandoffService, useValue: buyerHandoff },
        { provide: AuthService, useValue: staffAuth },
        { provide: ConfigService, useValue: { get: () => undefined } },
        { provide: GoogleOAuthService, useValue: {} },
        { provide: AppleOAuthService, useValue: {} },
        { provide: StaffHandoffService, useValue: staffHandoff },
        { provide: AuditService, useValue: { log: jest.fn() } },
      ],
    })
      .overrideGuard(BuyerJwtAuthGuard)
      .useValue({ canActivate: stamp({ sub: "b-1", buyerId: "b-1", tenantId: "t-1" }) })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: stamp({ id: "u-1", sub: "u-1", tenantId: "t-1" }) })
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
    for (const m of [
      ...Object.values(buyerAuth),
      ...Object.values(staffAuth),
      staffHandoff.exchange,
      buyerHandoff.exchange,
    ])
      m.mockReset();
    buyerAuth.refresh.mockResolvedValue({ accessToken: "A", refreshToken: "BR2", buyer: {} });
    buyerAuth.logout.mockResolvedValue({ message: "Logged out successfully" });
    staffAuth.refresh.mockResolvedValue({ accessToken: "A", refreshToken: "SR2", user: {} });
    staffAuth.logout.mockResolvedValue({ message: "Logged out successfully" });
    staffHandoff.exchange.mockResolvedValue({ accessToken: "A", refreshToken: "SR3", user: {} });
    buyerHandoff.exchange.mockResolvedValue({ accessToken: "A", refreshToken: "BR3", buyer: {} });
  });

  it("staff: body-token refresh with a foreign Origin and no cookie gives 200", async () => {
    const res = await request(app.getHttpServer())
      .post("/auth/refresh")
      .set("Origin", FOREIGN)
      .send({ refreshToken: "STAFF_BODY_TOK" });
    expect(res.status).toBe(200);
    expect(staffAuth.refresh).toHaveBeenCalledWith("STAFF_BODY_TOK", expect.anything());
  });

  it("staff: logout with a foreign Origin and no cookie gives 200", async () => {
    const res = await request(app.getHttpServer())
      .post("/auth/logout")
      .set("Origin", FOREIGN)
      .send({});
    expect(res.status).toBe(200);
    expect(staffAuth.logout).toHaveBeenCalled();
  });

  it("staff: handoff/exchange with a foreign Origin and no cookie gives 200", async () => {
    const res = await request(app.getHttpServer())
      .post("/auth/handoff/exchange")
      .set("Origin", FOREIGN)
      .send({ code: "HANDOFF_CODE" });
    expect(res.status).toBe(200);
    expect(staffHandoff.exchange).toHaveBeenCalled();
  });

  it("buyer: body-token refresh with a foreign Origin and no cookie gives 200", async () => {
    const res = await request(app.getHttpServer())
      .post("/buyer/auth/refresh")
      .set("Origin", FOREIGN)
      .send({ refreshToken: "BUYER_BODY_TOK" });
    expect(res.status).toBe(200);
    expect(buyerAuth.refresh).toHaveBeenCalledWith("BUYER_BODY_TOK", expect.anything());
  });

  it("buyer: logout with a foreign Origin and no cookie gives 200", async () => {
    const res = await request(app.getHttpServer())
      .post("/buyer/auth/logout")
      .set("Origin", FOREIGN)
      .send({});
    expect(res.status).toBe(200);
    expect(buyerAuth.logout).toHaveBeenCalled();
  });

  it("buyer: handoff/exchange with a foreign Origin and no cookie gives 200", async () => {
    const res = await request(app.getHttpServer())
      .post("/buyer/auth/handoff/exchange")
      .set("Origin", FOREIGN)
      .send({ code: "HANDOFF_CODE" });
    expect(res.status).toBe(200);
    expect(buyerHandoff.exchange).toHaveBeenCalled();
  });

  it("realms do not cross: the OTHER realm's cookie does not trigger the check on this realm's refresh", async () => {
    const staff = await request(app.getHttpServer())
      .post("/auth/refresh")
      .set("Cookie", "rf_buyer_refresh=BUYER_COOKIE_TOK")
      .set("Origin", FOREIGN)
      .send({ refreshToken: "STAFF_BODY_TOK" });
    expect(staff.status).toBe(200);
    const buyer = await request(app.getHttpServer())
      .post("/buyer/auth/refresh")
      .set("Cookie", "rf_refresh=STAFF_COOKIE_TOK")
      .set("Origin", FOREIGN)
      .send({ refreshToken: "BUYER_BODY_TOK" });
    expect(buyer.status).toBe(200);
  });
});
