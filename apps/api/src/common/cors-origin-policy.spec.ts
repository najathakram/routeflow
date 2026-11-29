import "reflect-metadata";
import { readFileSync, readdirSync } from "fs";
import { join } from "path";
import { Controller, Get, type INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { assertCookieOriginAllowed } from "../auth/refresh-cookie";
import { buildCorsOptions, isOriginAllowed } from "./cors-origin-policy";
import { listenOnLoopback } from "./testing/listen-loopback";

/**
 * B355 / SA-1419 S1 (R3): the CORS allow-list. "Any http://localhost:<port>" is a development convenience; in
 * production a page served from an arbitrary local port must not be trusted with credentialed requests.
 */

const PROD = { NODE_ENV: "production", CORS_ORIGINS: "https://app.example.test" };
const DEV = { NODE_ENV: "development" };

describe("isOriginAllowed (B355 R3)", () => {
  it("REG-B355 R3 in production an http://localhost:5555 origin is NOT allowed", () => {
    expect(isOriginAllowed("http://localhost:5555", PROD)).toBe(false);
  });

  it("REG-B355 R3 off production any localhost port is allowed", () => {
    expect(isOriginAllowed("http://localhost:5555", DEV)).toBe(true);
    expect(isOriginAllowed("http://localhost:5555", { NODE_ENV: "test" })).toBe(true);
  });

  it("an explicit CORS_ORIGINS entry is allowed in production, even a localhost one an operator chose", () => {
    expect(isOriginAllowed("https://app.example.test", PROD)).toBe(true);
    expect(
      isOriginAllowed("http://localhost:3001", { ...PROD, CORS_ORIGINS: "http://localhost:3001" }),
    ).toBe(true);
  });

  it("a foreign origin is never allowed", () => {
    expect(isOriginAllowed("https://evil.example", PROD)).toBe(false);
    expect(isOriginAllowed("https://evil.example", DEV)).toBe(false);
  });

  it("CORS_WILDCARD_DOMAINS allows a subdomain and not a lookalike", () => {
    const env = { ...PROD, CORS_WILDCARD_DOMAINS: "example.test" };
    expect(isOriginAllowed("https://shop.example.test", env)).toBe(true);
    expect(isOriginAllowed("https://shop.example.test.evil.example", env)).toBe(false);
    expect(isOriginAllowed("https://evilexample.test", env)).toBe(false);
  });

  it("with no CORS_ORIGINS the local-development defaults apply", () => {
    expect(isOriginAllowed("http://localhost:3001", DEV)).toBe(true);
  });
});

describe("pin (B355 R3): main.ts holds no CORS rule of its own", () => {
  const main = readFileSync(join(__dirname, "..", "main.ts"), "utf8").replace(
    /\/\*[\s\S]*?\*\/|\/\/.*$/gm,
    "",
  );

  it("the any-localhost regex lives only in cors-origin-policy.ts, and main.ts asks it", () => {
    expect(main).not.toMatch(/localhost:\\d\+/);
    expect(main).toContain("enableCors(buildCorsOptions())");
    expect(main).not.toMatch(/origin:\s*\(/); // no inline origin callback
  });

  it("no non-spec source file other than cors-origin-policy.ts holds a localhost-port rule (one matcher)", () => {
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (
          /\.ts$/.test(e.name) &&
          !/\.spec\.ts$/.test(e.name) &&
          /localhost:\\d/.test(readFileSync(p, "utf8"))
        )
          hits.push(e.name);
      }
    };
    walk(join(__dirname, ".."));
    expect(hits).toEqual(["cors-origin-policy.ts"]);
  });
});

describe("pin (B355): exact scheme+host+port matching on the allow-list", () => {
  const env = { NODE_ENV: "production", CORS_ORIGINS: "https://app.acme.test" };

  it("the exact origin is allowed", () => {
    expect(isOriginAllowed("https://app.acme.test", env)).toBe(true);
  });

  it.each([
    ["a suffix look-alike", "https://app.acme.test.evil.test"],
    ["a prefix look-alike", "https://evil-app.acme.test"],
    ["a substring look-alike", "https://xapp.acme.test"],
    ["a path or trailing slash", "https://app.acme.test/"],
    ["a different port", "https://app.acme.test:8443"],
    ["a different scheme", "http://app.acme.test"],
    ["a userinfo trick", "https://app.acme.test@evil.test"],
    ["a different case host", "https://APP.acme.test"],
  ])("%s is refused", (_label, origin) => {
    expect(isOriginAllowed(origin, env)).toBe(false);
  });
});

describe("pin (B355): ONE matcher for CORS and the cookie Origin check", () => {
  const ENVS = [
    { NODE_ENV: "production", CORS_ORIGINS: "https://app.acme.test" },
    {
      NODE_ENV: "production",
      CORS_ORIGINS: "https://app.acme.test",
      CORS_WILDCARD_DOMAINS: "acme.test",
    },
    { NODE_ENV: "development" },
  ];
  const ORIGINS = [
    "https://app.acme.test",
    "https://shop.acme.test",
    "https://app.acme.test.evil.test",
    "http://localhost:3001",
    "http://localhost:5555",
    "https://evil.example",
  ];

  it("for every env and origin, the CORS callback allows exactly when assertCookieOriginAllowed passes", () => {
    for (const env of ENVS) {
      const cors = buildCorsOptions(env);
      for (const origin of ORIGINS) {
        let corsAllowed = false;
        cors.origin(origin, (err, allow) => {
          corsAllowed = !err && allow === true;
        });
        let cookieAllowed = true;
        try {
          assertCookieOriginAllowed({ headers: { origin } }, env);
        } catch {
          cookieAllowed = false;
        }
        expect({ env, origin, cookieAllowed }).toEqual({ env, origin, cookieAllowed: corsAllowed });
      }
    }
  });

  it("any-localhost is trusted only off production, by both layers", () => {
    const prod = { NODE_ENV: "production", CORS_ORIGINS: "https://app.acme.test" };
    expect(() =>
      assertCookieOriginAllowed({ headers: { origin: "http://localhost:5555" } }, prod),
    ).toThrow();
    expect(() =>
      assertCookieOriginAllowed(
        { headers: { origin: "http://localhost:5555" } },
        { NODE_ENV: "development" },
      ),
    ).not.toThrow();
  });
});

describe("pin (B355): the CORS response echoes the request Origin with credentials, never *", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const request = require("supertest");
  let app: INestApplication;

  @Controller("ping")
  class PingController {
    @Get()
    ping() {
      return { ok: true };
    }
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ controllers: [PingController] }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.enableCors(
      buildCorsOptions({ NODE_ENV: "production", CORS_ORIGINS: "https://app.acme.test" }),
    );
    await listenOnLoopback(app);
  });
  afterAll(async () => {
    await app.close();
  });

  it("an allowed Origin is echoed back exactly, with Allow-Credentials true", async () => {
    const res = await request(app.getHttpServer())
      .get("/ping")
      .set("Origin", "https://app.acme.test");
    expect(res.status).toBe(200);
    expect(res.headers["access-control-allow-origin"]).toBe("https://app.acme.test");
    expect(res.headers["access-control-allow-origin"]).not.toBe("*");
    expect(res.headers["access-control-allow-credentials"]).toBe("true");
  });

  it("a refused Origin gets no Allow-Origin header", async () => {
    const res = await request(app.getHttpServer())
      .get("/ping")
      .set("Origin", "https://app.acme.test.evil.test");
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("the preflight for an allowed Origin also echoes it with credentials", async () => {
    const res = await request(app.getHttpServer())
      .options("/ping")
      .set("Origin", "https://app.acme.test")
      .set("Access-Control-Request-Method", "POST");
    expect(res.headers["access-control-allow-origin"]).toBe("https://app.acme.test");
    expect(res.headers["access-control-allow-credentials"]).toBe("true");
  });
});

describe("pin (B355): every refresh-cookie reader and writer goes through auth/refresh-cookie.ts", () => {
  const read = (rel: string) => readFileSync(join(__dirname, "..", rel), "utf8");

  it("no auth controller names a refresh cookie or writes one by hand", () => {
    for (const rel of ["auth/auth.controller.ts", "buyer/buyer-auth.controller.ts"]) {
      const src = read(rel);
      expect(src).not.toMatch(/res\.(cookie|clearCookie)\(/);
      expect(src).not.toMatch(/["']rf_(buyer_)?refresh["']/);
    }
  });
});
