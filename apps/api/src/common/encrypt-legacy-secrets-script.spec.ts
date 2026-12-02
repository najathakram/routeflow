import fs from "node:fs";
import path from "node:path";

// AI limits PR-2: encrypt-legacy-secrets.mjs rewrites plaintext secret config rows. Dry run is the default and reads no
// value; `--apply` is behind `applyGate`; the ONE writer is the core (compare-and-swap). SQL: legacy-secrets.db.spec.ts.

const API_DIR = path.resolve(__dirname, "../..");
const SCRIPT = path.resolve(API_DIR, "scripts/encrypt-legacy-secrets.mjs");
const CORE = path.resolve(API_DIR, "scripts/lib/legacy-secrets-core.cjs");
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
const cli = strip(fs.readFileSync(SCRIPT, "utf8"));
const coreSrc = strip(fs.readFileSync(CORE, "utf8"));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const core = require(CORE);

describe("encrypt-legacy-secrets.mjs", () => {
  it("structural: the CLI holds no SQL writer; the core's one UPDATE is row-scoped with a compare-and-swap", () => {
    expect(cli).not.toMatch(/\b(UPDATE|INSERT|DELETE)\b/);
    expect(coreSrc.match(/\bUPDATE\s+"/g)).toHaveLength(1);
    expect(coreSrc).toMatch(/WHERE id = \$2 AND "\$\{col\}" = \$3/);
    expect(coreSrc).toMatch(/FOR UPDATE/);
    // never the bulk forms
    expect(coreSrc).not.toMatch(/\b(DELETE|TRUNCATE)\b/);
  });

  it("structural: it encrypts through the compiled EncryptionService, never its own crypto", () => {
    expect(cli).toContain('"dist", "common", "encryption.service.js"');
    for (const text of [cli, coreSrc]) {
      expect(text).not.toMatch(
        /createCipheriv|createDecipheriv|from "node:crypto"|require\("crypto"\)/,
      );
    }
  });

  it("structural: it goes through the live-target guard and prints no value", () => {
    expect(cli).toContain("protectedTenantIds(");
    expect(cli).toContain("confirmProtectedOverride(");
    expect(cli).not.toMatch(/console\.(log|error)\([^)]*\$\{[^}]*\b(value|old|plain|secret)\b/);
    expect(coreSrc).not.toMatch(/\blog\([^)]*\$\{[^}]*\b(value|old|enc|plain|secret)\b/);
  });

  it("the key lists live in ONE file the report script and this script both read", () => {
    const report = fs.readFileSync(
      path.join(API_DIR, "scripts/report-plaintext-secrets.mjs"),
      "utf8",
    );
    expect(report).toContain('from "./lib/secret-config-keys.cjs"');
    expect(cli + coreSrc).toContain("secret-config-keys.cjs");
  });

  it("applyGate: local or dry run passes; any other database needs override, backup, a terminal and the typed phrase", () => {
    const g = (o: object) => core.applyGate({ apply: true, local: false, rows: 7, ...o });
    const ok = { ok: true, phrase: null };
    expect(g({ apply: false })).toEqual(ok);
    expect(g({ rows: 0 })).toEqual(ok);
    expect(g({ local: true })).toEqual(ok);
    expect(g({})).toMatchObject({ ok: false });
    expect(g({ liveOverride: true })).toMatchObject({ ok: false });
    expect(g({ liveOverride: true, backupTaken: true })).toMatchObject({ ok: false });
    const all = { liveOverride: true, backupTaken: true, isTTY: true };
    expect(g(all)).toEqual({ ok: true, phrase: "ENCRYPT 7 LIVE" });
  });

  it("keyGate: the API's 64-hex key, proven by a stored ciphertext; with none stored a live run needs --first-run-key", () => {
    const g = (o: object) => core.keyGate({ keyHex: "ab".repeat(32), canary: "ok", ...o });
    expect(g({})).toEqual({ ok: true });
    for (const keyHex of [undefined, "", "short", "zz".repeat(32)])
      expect(g({ keyHex })).toMatchObject({ ok: false });
    expect(g({ canary: "failed", local: true })).toMatchObject({ ok: false });
    expect(g({ canary: "none", local: false })).toMatchObject({ ok: false });
    expect(g({ canary: "none", local: false, firstRun: true })).toEqual({ ok: true });
    expect(g({ canary: "none", local: true })).toEqual({ ok: true });
  });

  it("structural: a dry run is a read-only session; the protected ids reach the writer; no tenant id is printed", () => {
    expect(cli).toContain("default_transaction_read_only=on");
    expect(cli).toMatch(/encryptAll\(\{[^}]*\bprotectedIds,/);
    expect(cli).toContain("assertNoLiveProtectedTenants(");
    expect(cli).not.toMatch(/heldBack\.join|tenant id\(s\)/);
    expect(coreSrc.match(/INSERT INTO "AuditLog"/g)).toHaveLength(1); // one audit row per change, same transaction
  });

  it("structural: the live-tenant check and the key proof run BEFORE the typed confirmation", () => {
    expect(cli).toContain("liveTenantCount(");
    expect(cli.indexOf("keyGate(")).toBeGreaterThan(cli.indexOf("applyGate("));
    expect(cli.indexOf("askOnTty(`")).toBeGreaterThan(cli.indexOf("keyGate("));
  });

  // ── W-1181: the legacy TenantConfig.smtpPassword column goes through the same one writer ──────────────────────
  // A fake pg client: records each statement, answers the reads, applies the one UPDATE to its own row store.
  function fakePool(rows: Record<string, Record<string, Record<string, string | null>>>) {
    const sql: string[] = [];
    const tx = {
      query: async (q: string, params: unknown[] = []) => {
        sql.push(q);
        const table = /FROM "(\w+)"|UPDATE "(\w+)"/.exec(q);
        const t = table?.[1] ?? table?.[2];
        const col = /SELECT "(\w+)" AS value/.exec(q)?.[1] ?? /SET "(\w+)" =/.exec(q)?.[1];
        if (/FOR UPDATE/.test(q))
          return { rows: [{ value: rows[t!][params[0] as string]?.[col!] ?? null }] };
        if (/^UPDATE/.test(q.trim())) {
          const [enc, id, old] = params as string[];
          const row = rows[t!][id];
          if (!row || row[col!] !== old) return { rowCount: 0 };
          row[col!] = enc;
          return { rowCount: 1 };
        }
        return { rows: [] };
      },
      release: () => undefined,
    };
    return { sql, client: { connect: async () => tx } };
  }
  const realCipher = () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { EncryptionService } = require("./encryption.service");
    return new EncryptionService({
      get: (k: string) => (k === "ENCRYPTION_KEY" ? "cd".repeat(32) : undefined),
    });
  };
  const SHAPE = /^[0-9a-f]{32}:[0-9a-f]{32}:[A-Za-z0-9+/=]+$/;

  it("W-1181: the writer knows exactly three secret tables; TenantConfig keeps its secret in smtpPassword", () => {
    expect(core.SECRET_COLUMN).toEqual({
      SystemConfig: "value",
      PlatformConfig: "value",
      TenantConfig: "smtpPassword",
    });
    expect(Object.isFrozen(core.SECRET_COLUMN)).toBe(true);
  });

  it("W-1181: a plaintext TenantConfig.smtpPassword is encrypted by the real EncryptionService, compare-and-swap on the column", async () => {
    const cipher = realCipher();
    const store = { TenantConfig: { "tc-1": { smtpPassword: "legacy-PLAINTEXT-smtp" } } };
    const { sql, client } = fakePool(store);
    const ref = { table: "TenantConfig", id: "tc-1", tenantId: "t-1", key: "smtpPassword" };
    expect(await core.encryptRow(client, cipher, ref)).toBe("encrypted");
    const stored = store.TenantConfig["tc-1"].smtpPassword;
    expect(stored).toMatch(SHAPE);
    expect(stored).not.toContain("legacy-PLAINTEXT-smtp");
    expect(cipher.decrypt(stored)).toBe("legacy-PLAINTEXT-smtp");
    expect(sql.join("\n")).toContain(
      `SELECT "smtpPassword" AS value FROM "TenantConfig" WHERE id = $1 FOR UPDATE`,
    );
    expect(sql.join("\n")).toMatch(
      /UPDATE "TenantConfig" SET "smtpPassword" = \$1, "updatedAt" = now\(\) WHERE id = \$2 AND "smtpPassword" = \$3/,
    );
    // a second pass finds the cipher shape and leaves it alone (idempotent)
    expect(await core.encryptRow(client, cipher, ref)).toBe("already");
    expect(store.TenantConfig["tc-1"].smtpPassword).toBe(stored);
  });

  it("W-1181: a table outside the three is refused before any connection or SQL", async () => {
    const { sql, client } = fakePool({});
    const connect = jest.spyOn(client, "connect");
    await expect(
      core.encryptRow(client, realCipher(), { table: "User", id: "u", tenantId: "t", key: "x" }),
    ).rejects.toThrow(/not a secret table/);
    expect(connect).not.toHaveBeenCalled();
    expect(sql).toEqual([]);
  });

  it("W-1181: plaintextRefs lists TenantConfig rows by reference with their business, so a protected one is skipped", async () => {
    const seen: string[] = [];
    const client = {
      query: async (q: string) => {
        seen.push(q);
        return /FROM "TenantConfig"/.test(q)
          ? { rows: [{ id: "tc-9", tenantId: "t-guarded" }] }
          : { rows: [] };
      },
    };
    const refs = await core.plaintextRefs(client);
    expect(refs).toEqual([
      { table: "TenantConfig", id: "tc-9", tenantId: "t-guarded", key: "smtpPassword" },
    ]);
    const tcQuery = seen.find((q) => /FROM "TenantConfig"/.test(q))!;
    expect(tcQuery).toMatch(/SELECT id, "tenantId" FROM "TenantConfig"/); // never the value
    expect(tcQuery).toMatch(/"smtpPassword" <> '' AND "smtpPassword" !~ \$1/);
    const res = await core.encryptAll({
      client: {},
      cipher: null,
      refs,
      apply: true,
      protectedIds: new Set(["t-guarded"]),
      log: () => undefined,
    });
    expect(res).toMatchObject({ encrypted: 0, skippedProtected: 1 });
  });

  it("W-1181: the key canary also reads stored TenantConfig.smtpPassword ciphertext", async () => {
    const cipher = realCipher();
    const stored = cipher.encrypt("x");
    const client = {
      query: async (q: string) =>
        /FROM "TenantConfig"/.test(q) ? { rows: [{ value: stored }] } : { rows: [] },
    };
    expect(await core.keyCanary(client, cipher)).toBe("ok");
    const wrongKey = {
      decrypt: () => {
        throw new Error("bad key");
      },
    };
    expect(await core.keyCanary(client, wrongKey)).toBe("failed");
  });

  it("parseAllowProtected: every --allow-protected <id>, ids only", () => {
    const argv = ["--apply", "--allow-protected", "t-1", "--allow-protected", "t-2"];
    expect(core.parseAllowProtected(argv)).toEqual(["t-1", "t-2"]);
    expect(() => core.parseAllowProtected(["--allow-protected"])).toThrow(/needs a tenant id/);
  });
});
