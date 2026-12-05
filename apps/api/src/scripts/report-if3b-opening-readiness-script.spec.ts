import { spawnSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { pathToFileURL } from "url";

/**
 * IF-3b-PR0 (panel 2026-12-03 if3b-post-opening-items, owner box 1): the read-only readiness counts. `report(db)` is
 * driven with a fake client (no database): the five groups (a)-(e) come back as integers only, every query runs inside
 * one READ ONLY transaction that is rolled back, a named business must be a test tenant before any query, and the CLI
 * refuses without a connection or with a live slug before it connects.
 */
const API_DIR = path.resolve(__dirname, "../..");
const SCRIPT = path.join(API_DIR, "scripts", "report-if3b-opening-readiness.mjs");
const DEAD_URL = "postgresql://u:pw@127.0.0.1:1/nodb";

/** Runs `report(fakeDb, opts)` in a child node; the fake answers by table and records every query. */
function probe(opts: object, fixture: Record<string, { k: string; n: number }[]>, failOn?: string) {
  const code = `
    import { report } from ${JSON.stringify(pathToFileURL(SCRIPT).href)};
    const fixture = ${JSON.stringify(fixture)}; const failOn = ${JSON.stringify(failOn ?? null)};
    const log = [];
    const db = { async query(sql, params) {
      log.push({ sql, params: params ?? [] });
      if (failOn && sql.includes(failOn)) throw new Error("boom");
      if (sql.includes('FROM "Tenant"')) return { rows: [{ id: "t-qa" }] };
      for (const [tag, rows] of Object.entries(fixture)) if (sql.includes(tag)) return { rows };
      return { rows: [] };
    } };
    let out = null, err = null;
    try { out = await report(db, ${JSON.stringify(opts)}); } catch (e) { err = e.message; }
    console.log(JSON.stringify({ out, err, log }));`;
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    encoding: "utf8",
    cwd: API_DIR,
  });
  expect(res.stderr).toBe("");
  return JSON.parse(res.stdout) as {
    out: Record<string, number> | null;
    err: string | null;
    log: { sql: string; params: unknown[] }[];
  };
}

const FIXTURE = {
  '"LegacyImportIssue"': [
    { k: "OPEN_ITEM_DUPLICATE", n: 3 },
    { k: "UNKNOWN_CUSTOMER", n: 4 },
  ],
  '"sourceKey"': [{ k: "STAGED", n: 5 }],
  '"sourceTxnId"': [{ k: "all", n: 6 }],
  '"ImportExternalRef"': [{ k: "all", n: 0 }],
  // Last: the issue and key-change queries also name the opening-file test; the fake takes the first tag found.
  '"LegacyImportFile" f': [
    { k: "STAGED", n: 2 },
    { k: "CONFIRMED", n: 1 },
  ],
};

describe("REG-IF3B-PR0 report-if3b-opening-readiness", () => {
  it("returns the five groups as integers only, every status and code zero-filled", () => {
    const { out, err } = probe({}, FIXTURE);
    expect(err).toBeNull();
    expect(out).toMatchObject({
      a_opening_batches_STAGED: 2,
      a_opening_batches_CONFIRMED: 1,
      a_opening_batches_UPLOADED: 0,
      a_confirmed_with_open_items: 1,
      b_issue_OPEN_ITEM_DUPLICATE: 3,
      b_issue_BLANK_DOCUMENT_NUMBER: 0,
      b_issue_UNKNOWN_CUSTOMER: 4,
      c_key_changes_STAGED: 5,
      c_key_changes_DISCARDED: 0,
      d_rows_with_txn_id: 6,
      e_confirmed_bindings: 0,
    });
    expect(Object.keys(out!)).toHaveLength(18);
    for (const v of Object.values(out!)) expect(Number.isInteger(v)).toBe(true);
  });

  it("opens one READ ONLY transaction first and always rolls back, even when a count fails", () => {
    for (const failOn of [undefined, '"sourceTxnId"']) {
      const { log, err } = probe({}, FIXTURE, failOn);
      expect(err).toBe(failOn ? "boom" : null);
      expect(log[0].sql).toBe("BEGIN READ ONLY");
      expect(log[log.length - 1].sql).toBe("ROLLBACK");
      expect(log.some((q) => /COMMIT/i.test(q.sql))).toBe(false);
    }
  });

  it("the key-change count compares the number part with its trimmed, collapsed, lower-cased form", () => {
    const sql = probe({}, FIXTURE).log.find((q) => q.sql.includes('"sourceKey"'))!.sql;
    expect(sql).toMatch(/lower\(regexp_replace\(btrim\(/);
    expect(sql).toContain("strpos(");
  });

  it("a named live business is refused before any query; a qa-* business scopes every count", () => {
    const live = probe({ tenantSlug: "acme" }, FIXTURE);
    expect(live.err).toMatch(/Test-tenant policy violation/);
    expect(live.log).toHaveLength(0);
    const qa = probe({ tenantSlug: "qa-if3b" }, FIXTURE);
    expect(qa.err).toBeNull();
    const counts = qa.log.filter((q) => /COUNT\(/.test(q.sql));
    expect(counts).toHaveLength(5);
    for (const q of counts) expect(q.params).toEqual(["t-qa"]);
  });

  it("contains no write or DDL statement text", () => {
    const src = fs
      .readFileSync(SCRIPT, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    expect(src).not.toMatch(/\b(INSERT|UPDATE|DELETE|ALTER|CREATE|DROP|TRUNCATE|GRANT|COPY)\b/i);
  });

  it("the CLI refuses with exit 2 before connecting: no connection, an unknown flag, a live slug", () => {
    const run = (args: string[], url: string | null) =>
      spawnSync(process.execPath, [SCRIPT, ...args], {
        encoding: "utf8",
        cwd: API_DIR,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          ...(url ? { DATABASE_URL: url } : {}),
        } as NodeJS.ProcessEnv,
      });
    expect(run([], null).status).toBe(2);
    expect(run(["--apply"], DEAD_URL).status).toBe(2);
    const live = run(["--tenant", "acme"], DEAD_URL);
    expect(live.status).toBe(2);
    expect(live.stderr).not.toMatch(/ECONNREFUSED|failed \(/);
  });
});
