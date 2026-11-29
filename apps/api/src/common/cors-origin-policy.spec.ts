import { readFileSync } from "fs";
import { join } from "path";
import { isOriginAllowed } from "./cors-origin-policy";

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
    expect(main).toContain("isOriginAllowed(");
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
