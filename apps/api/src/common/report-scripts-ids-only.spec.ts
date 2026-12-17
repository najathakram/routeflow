import { spawnSync } from "child_process";
import * as fs from "fs";
import * as path from "path";

/**
 * Lead rule for owner-run reports (R5): the output carries counts and internal ids / anonymous labels ONLY - never a
 * slug, a business name or an email - and the session is read-only (`default_transaction_read_only`, statement and lock
 * timeouts). Each report has a `--self-test` that needs no database. Covered here: the dunning pause blast-radius report,
 * the RF invoice calendar census, the READ_ONLY-sellers-with-buyers count (the A3 flip gate), the sitting-4 sizing
 * + rounding census, and the two money censuses (exempt customers' orders carrying tax, and the SA-780 order-discount
 * census).
 */
const API_DIR = path.resolve(__dirname, "../..");
const REPORTS = [
  "report-billing-pause-blast-radius",
  "report-rf-invoice-calendar-census",
  "report-read-only-sellers-with-buyers",
  "report-sitting4-sizing", // SA-772 §4 step 5 + SA-814 §3 C1-C4 (sitting 4)
  "report-exempt-orders-taxed",
  "report-order-discounts",
  "report-cross-tenant-refs", // row 681 (SA-936) cross-tenant ref census
  "report-order-taxrate-census", // T15 / SA-761 Order.taxRate snapshot census
].map((n) => ({ name: n, file: path.resolve(API_DIR, "scripts", `${n}.mjs`) }));

const read = (f: string) => fs.readFileSync(f, "utf8");
/** Source with block and line comments blanked, so prose never counts. */
const code = (src: string) =>
  src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");

const SET_RO = '"SET default_transaction_read_only = on"';

describe.each(REPORTS)("$name", ({ file }) => {
  const src = read(file);
  const noDbEnv = () => {
    const env: Record<string, string | undefined> = { ...process.env, DATABASE_URL: "" };
    for (const k of [
      "POSTGRES_USER",
      "POSTGRES_PASSWORD",
      "POSTGRES_DB",
      "RAILWAY_TCP_PROXY_DOMAIN",
      "RAILWAY_TCP_PROXY_PORT",
    ])
      delete env[k];
    return env as NodeJS.ProcessEnv;
  };

  it("--self-test passes with no database", () => {
    const res = spawnSync(process.execPath, [file, "--self-test"], {
      encoding: "utf8",
      cwd: API_DIR,
      env: noDbEnv(),
    });
    expect(res.stderr).toBe("");
    expect(res.stdout.trim()).toBe("self-test ok");
    expect(res.status).toBe(0);
  });

  it("exits 2 without connecting when no database url is configured", () => {
    const res = spawnSync(process.execPath, [file], {
      encoding: "utf8",
      cwd: API_DIR,
      env: noDbEnv(),
    });
    expect(res.status).toBe(2);
    expect(res.stdout).toBe("");
  });

  it("the session is read-only with statement and lock timeouts, set before any query runs", () => {
    const c = code(src);
    expect(c).toContain(SET_RO);
    expect(c).toMatch(/statement_timeout/);
    expect(c).toMatch(/lock_timeout/);
    // either the very first query call IS the read-only SET, or the session list the loop runs starts with it
    const first = c.search(/\.query\(/);
    const firstIsSet = c.slice(first).startsWith(`.query(${SET_RO})`);
    const listedFirst = new RegExp(`READ_ONLY_SESSION\\s*=\\s*\\[\\s*${SET_RO}`).test(c);
    expect(firstIsSet || listedFirst).toBe(true);
  });

  it("contains no write or DDL statement", () => {
    const templates = (code(src).match(/`[^`]*`/g) ?? []).join("\n");
    expect(templates).not.toMatch(
      /\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP|CREATE|GRANT|COPY)\b/i,
    );
  });

  it("selects no slug, business name or email column (ids and counts only)", () => {
    const templates = (code(src).match(/`[^`]*`/g) ?? []).join("\n");
    expect(templates).not.toMatch(/\bslug\b|\bemail\b|businessName|\b[a-z]\."?name"?\b/i);
  });
});

/**
 * Opus #3696 MUST 3: the same rule for the owner-run WRITERS' output. They may read a slug to classify a tenant (test or
 * live) but never print one, a business name or a product name, nor store one in a plan file: every console line, every
 * report row and every file they write carries ids and counts only.
 */
const WRITERS = [
  "b562-d1-ledger-gap-backfill",
  "b562-d2-average-repair",
  "unit-repair-cost",
  "lib/dry-run-report", // W-2168 / W-2158: the two dry-run reports print ids and amounts only
].map((n) => ({
  name: n,
  file: path.resolve(API_DIR, "scripts", `${n}.mjs`),
}));
const SLUG_OR_NAME = /\bslug\b|tenantSlug|\.name\b|\bname\s*:|businessName|\bemail\b/;
/** The source text of every call to `callee(`, comments stripped, by balanced parentheses. */
function callTexts(src: string, callee: RegExp): string[] {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  const out: string[] = [];
  for (const m of code.matchAll(callee)) {
    let depth = 0;
    let i = (m.index ?? 0) + m[0].length - 1;
    const start = i;
    for (; i < code.length; i += 1) {
      if (code[i] === "(") depth += 1;
      else if (code[i] === ")" && (depth -= 1) === 0) break;
    }
    out.push(code.slice(start, i + 1));
  }
  return out;
}

describe.each(WRITERS)(
  "$name: output carries ids and counts only (no slug, no name)",
  ({ file }) => {
    const src = fs.readFileSync(file, "utf8");
    it("no console line, report row or written file names a slug, a business or a product name", () => {
      const emitted = [
        ...callTexts(src, /\bconsole\.(?:log|error|warn)\(/g),
        ...callTexts(src, /\breport\.push\(/g),
        ...callTexts(src, /\bwriteFileSync\(/g),
      ];
      expect(emitted.length).toBeGreaterThan(0);
      expect(emitted.filter((t) => SLUG_OR_NAME.test(t))).toEqual([]);
    });
  },
);
