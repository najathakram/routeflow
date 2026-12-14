#!/usr/bin/env node
/**
 * data-integrity-report.self-test.mjs (W-1505 PR 2): runs the real report against a stub `pg`
 * (a module hook swaps the `pg` import for a recorder), so no database is needed.
 *
 * It pins the three report defects on the wrong value:
 *   D1  a check that errors ("ERR" row) must make the run exit 2, not 0 ("all clear").
 *   D2  the invoice payment sums (overpaid / paid-with-balance / unpaid-with-payments) count
 *       only confirmed payments (status = 'PAID', the @routeflow/pricing CONFIRMED_STATUS rule),
 *       so a PENDING or DRAFT row no longer hides a short-paid PAID invoice or fakes an overpayment.
 *   D3  the wallet / existence checks (payment-on-dead-invoice, creditnote-used-drift,
 *       advance-balance-drift) deliberately keep "not VOID".
 * Plus: the read-only session settings still run before any check, and --tenant scopes every check.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(REPO, "scripts", "data-integrity-report.mjs");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "rf-dir-selftest-"));

// ── stub pg: records every statement, answers by STUB_MODE ───────────────────
fs.writeFileSync(
  path.join(TMP, "pg-stub.mjs"),
  `import fs from "node:fs";
const MODE = process.env.STUB_MODE;
const LOG = process.env.STUB_LOG;
let checkNo = 0;
class Client {
  async connect() {}
  async end() {}
  async query(sql, params = []) {
    fs.appendFileSync(LOG, JSON.stringify({ sql, params }) + "\\n");
    if (/^SET /.test(sql.trim())) return { rows: [] };
    if (/FROM "Tenant" WHERE slug/.test(sql)) return { rows: [{ id: "tenant-stub-id" }] };
    checkNo += 1;
    if (MODE === "err") throw new Error("stub: relation does not exist");
    if (MODE === "err-one" && checkNo === 3) throw new Error("stub: column does not exist");
    if (MODE === "rows") return { rows: [{ id: "row-1", amount: 1 }] };
    return { rows: [] };
  }
}
export default { Client };
export { Client };
`,
);
fs.writeFileSync(
  path.join(TMP, "hooks.mjs"),
  `const STUB = ${JSON.stringify(pathToFileURL(path.join(TMP, "pg-stub.mjs")).href)};
export async function resolve(specifier, context, next) {
  if (specifier === "pg") return { url: STUB, shortCircuit: true };
  if (specifier === "@routeflow/pricing" && process.env.STUB_PRICING === "missing") {
    const e = new Error("Cannot find package '@routeflow/pricing' (stub: dist not built)");
    e.code = "ERR_MODULE_NOT_FOUND";
    throw e;
  }
  return next(specifier, context);
}
`,
);
fs.writeFileSync(
  path.join(TMP, "register.mjs"),
  `import { register } from "node:module";
register(${JSON.stringify(pathToFileURL(path.join(TMP, "hooks.mjs")).href)});
`,
);

function runReport(mode, extraArgs = []) {
  const log = path.join(TMP, `${mode}-${extraArgs.length}.jsonl`);
  fs.writeFileSync(log, "");
  const r = spawnSync(
    process.execPath,
    ["--import", pathToFileURL(path.join(TMP, "register.mjs")).href, SCRIPT, ...extraArgs],
    {
      cwd: REPO,
      encoding: "utf8",
      env: {
        ...process.env,
        DATABASE_URL: "postgresql://stub:stub@127.0.0.1:1/stub",
        STUB_MODE: mode,
        STUB_PRICING: mode === "pricing-missing" ? "missing" : "",
        STUB_LOG: log,
      },
      timeout: 60_000,
    },
  );
  const calls = fs
    .readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, calls };
}

let failed = 0;
function check(name, ok, detail = "") {
  if (ok) console.log(`  ok    ${name}`);
  else {
    failed += 1;
    console.log(`  FAIL  ${name}${detail ? `\n        ${detail}` : ""}`);
  }
}

// D1: exit codes
const err = runReport("err");
check(
  "D1 every check errors -> exit 2 (was 0: an all-ERR run read as clean)",
  err.status === 2,
  `exit ${err.status}; ${err.stderr.trim().slice(0, 200)}`,
);
const errOne = runReport("err-one");
check("D1 one check errors, none critical -> exit 2", errOne.status === 2, `exit ${errOne.status}`);
const clean = runReport("clean");
check(
  "clean run -> exit 0",
  clean.status === 0,
  `exit ${clean.status}; ${clean.stderr.trim().slice(0, 200)}`,
);
const rows = runReport("rows");
check("critical rows, no errors -> exit 1", rows.status === 1, `exit ${rows.status}`);

// A run that cannot load @routeflow/pricing (dist not built) is a failed run: exit 2 before any
// database statement, never 1 ("critical rows found") [R-487 LOW].
const noPricing = runReport("pricing-missing");
check(
  "@routeflow/pricing cannot load -> exit 2 with a build hint, no DB statement",
  noPricing.status === 2 &&
    noPricing.calls.length === 0 &&
    noPricing.stderr.includes("@routeflow/pricing"),
  `exit ${noPricing.status}; ${noPricing.calls.length} statements; ${noPricing.stderr.trim().slice(0, 200)}`,
);

// Read-only first
const firstTwo = clean.calls.slice(0, 2).map((c) => c.sql.trim());
check(
  "read-only session + timeout are the first two statements",
  firstTwo[0] === "SET default_transaction_read_only = on" &&
    /^SET statement_timeout/.test(firstTwo[1] ?? ""),
  JSON.stringify(firstTwo),
);

// D2: the invoice payment sums count confirmed payments only
const sqls = clean.calls.map((c) => c.sql);
const invoiceSums = sqls.filter((s) => /\) p ON p\."invoiceId" = i\.id/.test(s));
check(
  "four invoice payment-sum checks found",
  invoiceSums.length === 4,
  `found ${invoiceSums.length}`,
);
for (const s of invoiceSums) {
  const sub = s.match(/FROM "InvoicePayment"[^)]*GROUP BY 1/)?.[0] ?? "";
  check(
    `D2 invoice sum counts status = 'PAID' only: ${sub.replace(/\s+/g, " ")}`,
    /WHERE status = 'PAID'/.test(sub) && !/<> 'VOID'/.test(sub),
  );
}

// D3: wallet / existence checks keep not-VOID
const keepNotVoid = [
  ["payment-on-dead-invoice", /method IN \('CREDIT_NOTE','ADVANCE'\)/],
  ["creditnote-used-drift", /SUM\(amount\) AS applied[\s\S]*?"creditNoteId" IS NOT NULL/],
  ["advance-balance-drift", /SUM\(amount\) AS applied[\s\S]*?"advancePaymentId" IS NOT NULL/],
];
for (const [name, marker] of keepNotVoid) {
  // W-2034: a refund draws the wallet only once PAID; the payment part keeps not-VOID
  const refundPart = /FROM "CustomerRefund" WHERE status = 'PAID'/;
  const found = sqls.find((q) => marker.test(q)) ?? "";
  const s = found.replace(refundPart, "");
  check(
    `D3 ${name} reads paid refunds ${name.endsWith("-drift") ? "exactly once" : "never"}`,
    found.split(refundPart).length - 1 === (name.endsWith("-drift") ? 1 : 0),
  );
  check(
    `D3 ${name} keeps status <> 'VOID'`,
    /status <> 'VOID'/.test(s) && !/status = 'PAID'/.test(s),
  );
}

// --tenant scopes every check with $1
const scoped = runReport("clean", ["--tenant", "e2e-routeflow"]);
const checkCalls = scoped.calls.filter(
  (c) => !/^SET /.test(c.sql.trim()) && !/FROM "Tenant" WHERE slug/.test(c.sql),
);
check(
  "--tenant: every check runs with the tenant id as $1",
  scoped.status === 0 &&
    checkCalls.length > 0 &&
    checkCalls.every((c) => c.params[0] === "tenant-stub-id" && /\$1/.test(c.sql)),
  `exit ${scoped.status}; ${checkCalls.filter((c) => !/\$1/.test(c.sql)).length} unscoped`,
);

// W-1797 PR-3: the four write-off detection checks exist, at severity high (never critical, so the exit
// code and the clean test-tenant gate do not change); the SQL itself is proved by
// apps/api/src/common/data-integrity-checks.db.spec.ts (real Postgres, CI only).
for (const name of [
  "writeoff-events-differ-from-balance",
  "writeoff-legacy-no-events-or-date",
  "void-with-net-writeoff-events",
  "writeoff-check-payment-not-cleared",
]) {
  const row = clean.stdout.split("\n").find((l) => l.startsWith(`${name} `)) ?? "";
  check(
    `W-1797 ${name} is listed with severity high and 0 rows`,
    /^\S+\s+high\s+0\s/.test(row),
    row || "check name absent from the summary table",
  );
}
check("W-1797 default run still exits 0 with the four new checks", clean.status === 0);

fs.rmSync(TMP, { recursive: true, force: true });
if (failed) {
  console.error(`\ndata-integrity-report self-test: ${failed} failed`);
  process.exit(1);
}
console.log("\ndata-integrity-report self-test: all passed");
