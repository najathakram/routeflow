import "reflect-metadata";
import { type INestApplication, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { JwtService } from "@nestjs/jwt";
import { Test } from "@nestjs/testing";
import * as crypto from "crypto";
import { AuditService } from "../audit/audit.service";
import { listenOnLoopback } from "../common/testing/listen-loopback";
import { AppleOAuthService } from "./apple-oauth.service";
import { AuthController } from "./auth.controller";
import { AuthService } from "./auth.service";
import { GoogleOAuthService } from "./google-oauth.service";
import { StaffHandoffService } from "./handoff/staff-handoff.service";
import { STAFF_REFRESH_AUDIENCE } from "./session-token";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const request = require("supertest");

/**
 * b355: POST /auth/refresh with a body token and a refresh cookie. The body token is the session the
 * client asked to renew; the cookie stands in only when the body token verifies, its row is gone, and
 * both name the same account. The real AuthService and JwtService run over an in-memory row store.
 */

const JWT = {
  secret: crypto.randomBytes(32).toString("hex"),
  refreshSecret: crypto.randomBytes(32).toString("hex"),
  expiresIn: "15m",
  refreshExpiresIn: "7d",
};
const A = "u-qa-acme-a";
const B = "u-qa-acme-b";
type Row = { id: string; userId: string; tokenHash: string; expiresAt: Date };

const hash = (t: string) => crypto.createHash("sha256").update(t).digest("hex");
const userOf = (id: string, status = "ACTIVE") => ({
  id,
  username: id,
  password: "hashed",
  role: "OPERATOR",
  status,
  deletedAt: null,
  forcePasswordChange: false,
  tenantId: "t-qa-acme",
  isAdmin: false,
  canActAsDriver: false,
});

describe("refresh carrier order: body token first (b355)", () => {
  let app: INestApplication;
  const jwt = new JwtService({});
  const rows = new Map<string, Row>();
  const users = new Map<string, ReturnType<typeof userOf>>();
  let warn: jest.SpyInstance;

  const prisma = {
    refreshToken: {
      findUnique: jest.fn(async ({ where }: any) => rows.get(where.tokenHash) ?? null),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const row = rows.get(where.tokenHash);
        if (!row || row.id !== where.id) return { count: 0 };
        rows.delete(where.tokenHash);
        rows.set(data.tokenHash, { ...row, tokenHash: data.tokenHash, expiresAt: data.expiresAt });
        return { count: 1 };
      }),
      deleteMany: jest.fn(async ({ where }: any) => ({
        count: rows.delete(where.tokenHash) ? 1 : 0,
      })),
      upsert: jest.fn(),
    },
    user: { findUnique: jest.fn(async ({ where }: any) => users.get(where.id) ?? null) },
    tenant: { findUnique: jest.fn(async () => ({ slug: "qa-acme" })) },
  };

  /** A signed staff refresh token for `sub`; `withRow` stores its session row. */
  const session = (sub: string, withRow = true, rowId: string = crypto.randomUUID()) => {
    const token = jwt.sign(
      { sub, type: "staff", jti: crypto.randomUUID() },
      { secret: JWT.refreshSecret, expiresIn: "7d", audience: STAFF_REFRESH_AUDIENCE },
    );
    if (withRow) {
      const expiresAt = new Date(Date.now() + 86_400_000);
      rows.set(hash(token), { id: rowId, userId: sub, tokenHash: hash(token), expiresAt });
    }
    return token;
  };

  const refresh = (body: string | undefined, cookie: string | undefined) => {
    const req = request(app.getHttpServer()).post("/auth/refresh");
    if (cookie) req.set("Cookie", `rf_refresh=${cookie}`);
    return req.send(body ? { refreshToken: body } : {});
  };
  const subOf = (token: string) => (jwt.decode(token) as { sub: string }).sub;
  const cookieToken = (res: any) =>
    /rf_refresh=([^;]+)/.exec(String(res.headers["set-cookie"] ?? ""))?.[1];
  const disagreementLines = () =>
    warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("carrier"));

  beforeAll(async () => {
    const config = { get: (k: string) => (k === "jwt" ? JWT : undefined) };
    const entitlements = { claimsFor: async () => null };
    const auth = new AuthService(
      prisma as any,
      {} as any,
      jwt,
      config as any,
      {} as any,
      entitlements as any,
    );
    const moduleRef = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [
        { provide: AuthService, useValue: auth },
        { provide: ConfigService, useValue: { get: () => undefined } },
        { provide: GoogleOAuthService, useValue: {} },
        { provide: AppleOAuthService, useValue: {} },
        { provide: StaffHandoffService, useValue: {} },
        { provide: AuditService, useValue: { log: jest.fn() } },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    await listenOnLoopback(app);
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => {
    jest.clearAllMocks();
    rows.clear();
    users.clear();
    users.set(A, userOf(A));
    users.set(B, userOf(B));
    warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());

  it("T2: a body token for one account and a cookie for another serves the body's account", async () => {
    const body = session(A);
    const cookie = session(B);

    const res = await refresh(body, cookie);

    expect(res.status).toBe(200);
    expect(res.body.user.id).toBe(A);
    expect(subOf(cookieToken(res)!)).toBe(A);
    expect(rows.has(hash(cookie))).toBe(true); // the cookie's session is not rotated
  });

  it("T3: a refresh right after change-password succeeds with the new body token", async () => {
    const oldCookie = session(A, false); // its row was replaced by the password change
    const body = session(A);

    const res = await refresh(body, oldCookie);

    expect(res.status).toBe(200);
    expect(res.body.user.id).toBe(A);
    expect(rows.has(hash(body))).toBe(false); // the body's session rotated
  });

  it("T4 (guard): a body token whose row is gone is served from a cookie of the same account", async () => {
    const body = session(A, false);
    const cookie = session(A, true, "row-cookie-a");

    const res = await refresh(body, cookie);

    expect(res.status).toBe(200);
    expect(res.body.user.id).toBe(A);
    expect(rows.has(hash(cookie))).toBe(false);
    expect(rows.get(hash(res.body.refreshToken))?.id).toBe("row-cookie-a");
  });

  it("T5: a body token whose row is gone is refused when the cookie belongs to another account", async () => {
    const body = session(A, false);
    const cookie = session(B);

    const res = await refresh(body, cookie);

    expect(res.status).toBe(401);
    expect(rows.has(hash(cookie))).toBe(true);
    expect(prisma.refreshToken.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ tokenHash: hash(cookie) }) }),
    );
  });

  it.each([
    [
      "a bad signature",
      () => jwt.sign({ sub: A, type: "staff" }, { secret: crypto.randomBytes(32).toString("hex") }),
    ],
    [
      "an expired token",
      () =>
        jwt.sign(
          { sub: A, type: "staff", exp: Math.floor(Date.now() / 1000) - 60 },
          { secret: JWT.refreshSecret },
        ),
    ],
  ])(
    "T6: a body token that fails verification (%s) is refused whatever the cookie holds",
    async (_n, mint) => {
      const cookie = session(A);

      const res = await refresh(mint(), cookie);

      expect(res.status).toBe(401);
      expect(rows.has(hash(cookie))).toBe(true);
      expect(disagreementLines()).toHaveLength(0);
    },
  );

  it.each([
    ["has expired", (row: Row) => (row.expiresAt = new Date(Date.now() - 1000))],
    ["belongs to another account", (row: Row) => (row.userId = B)],
  ])("a body token whose row %s is refused and the cookie is not used", async (_n, spoil) => {
    const body = session(A);
    spoil(rows.get(hash(body))!);
    const cookie = session(A);

    const res = await refresh(body, cookie);

    expect(res.status).toBe(401);
    expect(rows.has(hash(cookie))).toBe(true);
    expect(disagreementLines()).toHaveLength(0);
  });

  it("a cookie equal to a body token whose row is gone is not tried twice", async () => {
    const token = session(A, false);

    const res = await refresh(token, token);

    expect(res.status).toBe(401);
    expect(prisma.refreshToken.findUnique).toHaveBeenCalledTimes(1);
    expect(disagreementLines()).toHaveLength(0);
  });

  it.each([
    ["same_account_rescue", A],
    ["other_account_ignored", B],
  ])(
    "T8: a carrier disagreement is logged once, without token text (%s)",
    async (outcome, cookieSub) => {
      const body = session(A, false);
      const cookie = session(cookieSub);

      await refresh(body, cookie);

      const lines = disagreementLines();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(outcome);
      expect(lines[0]).not.toContain(body);
      expect(lines[0]).not.toContain(cookie);
      expect(lines[0]).not.toContain(body.split(".")[1]);
      expect(lines[0]).not.toContain(cookie.split(".")[1]);
    },
  );

  it("an unavailable account is not retried with the cookie", async () => {
    users.set(A, userOf(A, "SUSPENDED"));
    const body = session(A);
    const cookie = session(A);

    const res = await refresh(body, cookie);

    expect(res.status).toBe(401);
    expect(res.body.message).toBe("Account unavailable");
    expect(rows.has(hash(cookie))).toBe(true); // the cookie was never presented
    expect(disagreementLines()).toHaveLength(0);
  });

  it("a body token alone renews its own session and sets the rotated cookie", async () => {
    const body = session(A);

    const res = await refresh(body, undefined);

    expect(res.status).toBe(200);
    expect(cookieToken(res)).toBe(res.body.refreshToken);
    expect(disagreementLines()).toHaveLength(0);
  });
});
