// static-claims.mjs: the no-jest check for T1 claims (infra-l2, 2026-11-29).
//
// A T1 row in state "proven" or "done" must have a test TITLED with its REG-B### token in a PLAIN
// test file. A title found only in *.db.spec.ts does not count: those specs are not in the jest
// reports campaign-check reads, so such a claim can never be discharged (the #4609 failure).
// Pure functions; the file system is injected so the self-test runs in milliseconds.

import fs from "node:fs";
import path from "node:path";
import { REG_TOKEN_RE } from "./reg-token.mjs";

export const STATIC_CLAIM_STATES = new Set(["proven", "done"]);
const PLAIN_TEST_RE = /\.(spec|test)\.(ts|tsx|js|jsx|mjs|cjs)$/;
const DB_SPEC_RE = /\.db\.spec\./;
const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  ".next",
  ".turbo",
  ".git",
  "coverage",
  "e2e",
  "local-assets",
]);
const ROOTS = ["apps/api", "apps/web", "apps/mobile", "packages"];

export function isPlainTestFile(file) {
  return PLAIN_TEST_RE.test(file) && !DB_SPEC_RE.test(file);
}

export function isDbSpecFile(file) {
  return DB_SPEC_RE.test(file);
}

// ids ("B123") whose REG token sits in a string on a non-comment line of `text`
export function regIdsInText(text) {
  const ids = new Set();
  for (const line of String(text).split("\n")) {
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
    for (const m of line.matchAll(REG_TOKEN_RE)) ids.add(`B${m[1]}`);
  }
  return ids;
}

export function walkTestFiles(root, fsImpl = fs) {
  const out = [];
  const visit = (dir) => {
    let entries;
    try {
      entries = fsImpl.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) visit(path.join(dir, e.name));
      } else if (PLAIN_TEST_RE.test(e.name)) out.push(path.join(dir, e.name));
    }
  };
  visit(root);
  return out;
}

// -> { plain: Set<id>, dbOnly: Set<id> } over the repo's test files
export function indexRegTitles(repoRoot, fsImpl = fs) {
  const plain = new Set();
  const db = new Set();
  for (const r of ROOTS) {
    for (const f of walkTestFiles(path.join(repoRoot, r), fsImpl)) {
      const ids = regIdsInText(fsImpl.readFileSync(f, "utf8"));
      for (const id of ids) (isDbSpecFile(f) ? db : plain).add(id);
    }
  }
  const dbOnly = new Set([...db].filter((id) => !plain.has(id)));
  return { plain, dbOnly };
}

// rows: ledger rows. Returns failure strings (empty = pass).
export function staticClaimFailures(rows, index) {
  const failures = [];
  for (const row of rows) {
    if (row.tier !== "T1" || !STATIC_CLAIM_STATES.has(row.state)) continue;
    if (index.plain.has(row.id)) continue;
    failures.push(
      index.dbOnly.has(row.id)
        ? `${row.id}: T1 "${row.state}" but REG-${row.id} is titled only in a *.db.spec.ts, which the jest reports campaign-check reads do not include. Add a plain spec test titled REG-${row.id}, or keep the row "queued".`
        : `${row.id}: T1 "${row.state}" but no plain test file has a test titled REG-${row.id}. Add one, or keep the row "queued".`,
    );
  }
  return failures;
}

export function readLedgerRows(statusDir, fsImpl = fs) {
  const rows = [];
  for (const f of fsImpl.readdirSync(statusDir).filter((n) => /^F\d{2}\.jsonl$/.test(n))) {
    for (const line of fsImpl.readFileSync(path.join(statusDir, f), "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        rows.push(JSON.parse(line));
      } catch {
        rows.push({ id: "?", tier: "?", state: "?", malformed: `${f}: ${line.slice(0, 60)}` });
      }
    }
  }
  return rows;
}

export function runStaticClaims({ repoRoot, statusDir, fsImpl = fs, log = console }) {
  const rows = readLedgerRows(statusDir, fsImpl);
  const failures = staticClaimFailures(rows, indexRegTitles(repoRoot, fsImpl));
  for (const f of failures) log.error(`✖ campaign-check --static-claims: ${f}`);
  if (!failures.length) log.log(`campaign-check --static-claims: ok (${rows.length} rows)`);
  return failures.length ? 1 : 0;
}
