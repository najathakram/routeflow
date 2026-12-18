import { spawnSync } from "node:child_process";
import path from "node:path";

// W-2357: the v13-1 publisher picks its own connection string. Under `railway run --service postgres`
// DATABASE_URL is the unreachable *.railway.internal host, so any Railway proxy variable means the proxy
// URL is built (a partial set throws, as for every writer, B768/B798); with none, DATABASE_URL is used
// (local:seed, DB specs). The publisher prints its redacted target before it connects, so each case runs the
// real script under ts-node against a closed loopback port and reads that line: no database needed.

const API_DIR = path.resolve(__dirname, "../..");
const TS_NODE = require.resolve("ts-node/dist/bin.js");

function runPublisher(extra: Record<string, string>) {
  const env: NodeJS.ProcessEnv = { ...process.env, TS_NODE_TRANSPILE_ONLY: "1" };
  delete env.DATABASE_URL;
  for (const k of Object.keys(env)) {
    if (k.startsWith("RAILWAY_") || k.startsWith("POSTGRES_")) delete env[k];
  }
  const res = spawnSync(
    process.execPath,
    [TS_NODE, "-r", "tsconfig-paths/register", "prisma/publish-plan-catalog-v13-1.ts"],
    { cwd: API_DIR, encoding: "utf8", env: { ...env, ...extra }, timeout: 120_000 },
  );
  return { stdout: res.stdout ?? "", stderr: res.stderr ?? "", status: res.status };
}

const PROXY = {
  POSTGRES_USER: "u",
  POSTGRES_PASSWORD: "p@ss/word",
  POSTGRES_DB: "proxydb",
  RAILWAY_TCP_PROXY_DOMAIN: "127.0.0.1",
  RAILWAY_TCP_PROXY_PORT: "1",
};
const INTERNAL = "postgresql://u:p@postgres.railway.internal:5432/railway";

describe("publish-plan-catalog-v13-1 connection string (W-2357)", () => {
  it("under Railway proxy vars the publisher targets the proxy URL, not DATABASE_URL", () => {
    const r = runPublisher({ ...PROXY, DATABASE_URL: INTERNAL });
    expect(r.stdout).toContain("target: 127.0.0.1:1/proxydb (dry run)");
    expect(r.stdout + r.stderr).not.toContain("railway.internal");
    expect(r.stdout).not.toContain("p@ss");
  });

  it("a partial proxy env throws and never falls back to DATABASE_URL", () => {
    const r = runPublisher({ POSTGRES_USER: "u", DATABASE_URL: INTERNAL });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Missing Railway proxy variables");
    expect(r.stdout).not.toContain("target:");
  });

  it("no proxy vars uses DATABASE_URL", () => {
    const r = runPublisher({ DATABASE_URL: "postgresql://u:p@127.0.0.1:2/plain" });
    expect(r.stdout).toContain("target: 127.0.0.1:2/plain (dry run)");
  });

  it("no proxy vars and no DATABASE_URL refuses", () => {
    const r = runPublisher({});
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("DATABASE_URL is not set");
  });
});
