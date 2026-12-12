/**
 * W-1954 F3 pin: no source outside `entitlements-mode.service.ts` writes PlatformConfig `entitlements.mode`.
 *
 * The shadow/live switch is the one lever that changes who decides every tenant's features at once. The pricing
 * program never flips it, and nothing but `EntitlementsModeService.setMode` (reached by the audited, sweep-gated
 * admin PUT) may write it: no seed, script, migration helper or second service.
 *
 * Predicate: a non-spec source file under apps/api/src or apps/api/scripts that names the key `entitlements.mode`
 * in code (comments removed) and also writes the PlatformConfig table (INSERT, UPDATE, DELETE or a Prisma write).
 * Reads (SELECT) are allowed.
 */
import * as fs from "fs";
import * as path from "path";

const API_ROOT = path.resolve(__dirname, "..", "..");
const OWNER = path.join("src", "billing", "entitlements-mode.service.ts").split(path.sep).join("/");

const WRITE =
  /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+"?PlatformConfig"?|\bplatformConfig\.(?:upsert|update|create|delete)\w*\s*\(|\.setConfig\s*\(|\bplatformConfig\.set\s*\(/i;

export function writesEntitlementsMode(source: string): boolean {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  return /entitlements\.mode/.test(code) && WRITE.test(code);
}

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "node_modules" && e.name !== "dist") walk(full, out);
    } else if (/\.(ts|js|mjs|cjs)$/.test(e.name) && !/\.(spec|test)\.[a-z]+$/.test(e.name)) {
      out.push(full);
    }
  }
  return out;
}

describe("entitlements.mode stays untouched (W-1954 F3)", () => {
  it("no source outside entitlements-mode.service.ts writes PlatformConfig entitlements.mode", () => {
    const writers = [...walk(path.join(API_ROOT, "src")), ...walk(path.join(API_ROOT, "scripts"))]
      .filter((f) => writesEntitlementsMode(fs.readFileSync(f, "utf8")))
      .map((f) => path.relative(API_ROOT, f).split(path.sep).join("/"));
    expect(writers.filter((w) => w !== OWNER)).toEqual([]);
    expect(writers).toContain(OWNER); // the pin still sees the one real writer
  });

  it("the predicate catches a fixture writer and lets a read and a comment through", () => {
    const key = '"entitlements.mode"';
    expect(
      writesEntitlementsMode(
        `await p.$executeRaw\`INSERT INTO "PlatformConfig" (key) VALUES (${key})\``,
      ),
    ).toBe(true);
    expect(writesEntitlementsMode(`platformConfig.upsert({ where: { key: ${key} } })`)).toBe(true);
    expect(writesEntitlementsMode(`SELECT value FROM "PlatformConfig" WHERE key = ${key}`)).toBe(
      false,
    );
    expect(writesEntitlementsMode(`// INSERT INTO "PlatformConfig" ${key}`)).toBe(false);
  });
});
