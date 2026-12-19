import { createRequire } from "node:module";
import { resolveReportDbUrl } from "./report-db-url.mjs";

/**
 * W-2357: the harness for owner-run, counts-only prod reports (the shape census-operator-deny-lists-w1496.mjs
 * proved): a read-only session confirmed with SHOW (exit 2 otherwise), one BEGIN READ ONLY ... ROLLBACK per query,
 * a statement timeout, the redacted target on stderr, JSON on stdout. The SQL a report passes selects counts only
 * (no id, slug, name, amount or number), and takes the test-tenant classification as $1 (exact slugs) and $2
 * (pattern source) from scripts/lib/test-tenants.cjs, never a literal slug.
 */
const require = createRequire(import.meta.url);
const {
  TEST_TENANT_SLUGS,
  TEST_TENANT_PATTERN,
} = require("../../../../scripts/lib/test-tenants.cjs");

export const DEFAULT_TIMEOUT_S = 120;

export function classParams() {
  return [[...TEST_TENANT_SLUGS], TEST_TENANT_PATTERN.source];
}

/** SQL for the class of a tenant slug column (NULL slug = no tenant). Uses $1 and $2. */
export const tenantClassSql = (slugCol) =>
  `CASE WHEN ${slugCol} IS NULL THEN 'no_tenant' WHEN ${slugCol} = ANY($1::text[]) OR ${slugCol} ~ $2::text THEN 'test' ELSE 'other' END`;

export function checkArgs(argv) {
  let timeoutS = DEFAULT_TIMEOUT_S;
  for (const a of argv) {
    const m = /^--timeout-s=(\d+)$/.exec(a);
    if (!m || Number(m[1]) < 1 || Number(m[1]) > 1800) {
      return {
        ok: false,
        message: `unknown or invalid argument: ${a} (usage: [--timeout-s=<1-1800>])`,
      };
    }
    timeoutS = Number(m[1]);
  }
  return { ok: true, timeoutS };
}

/** `queries` = { name: sql }. Returns { name: rows }. */
export async function runQueries(client, queries, { timeoutS = DEFAULT_TIMEOUT_S } = {}) {
  await client.query("SET default_transaction_read_only = on");
  const [{ transaction_read_only: ro }] = (await client.query("SHOW transaction_read_only")).rows;
  if (ro !== "on") throw Object.assign(new Error("session is not read-only"), { exitCode: 2 });
  await client.query(`SET statement_timeout = '${timeoutS}s'`);
  const out = {};
  for (const [name, sql] of Object.entries(queries)) {
    await client.query("BEGIN READ ONLY");
    try {
      out[name] = (await client.query(sql, classParams())).rows;
    } finally {
      await client.query("ROLLBACK");
    }
  }
  return out;
}

/** Exit codes: 0 ok, 1 failure (connect or query), 2 bad argument, no usable URL, or a session that is not read-only. */
export async function runReportMain(name, queries, argv) {
  const args = checkArgs(argv);
  if (!args.ok) {
    console.error(`${name}: ${args.message}`);
    return 2;
  }
  const url = resolveReportDbUrl(name);
  if (!url) return 2;
  const { Client } = require("pg");
  const client = new Client({ connectionString: url });
  let connected = false;
  try {
    try {
      await client.connect();
      connected = true;
    } catch (e) {
      // only the error code: a connect error message can carry the host
      console.error(`${name}: connect failed (${e.code ?? "no code"})`);
      return 1;
    }
    console.log(
      JSON.stringify(await runQueries(client, queries, { timeoutS: args.timeoutS }), null, 2),
    );
  } catch (e) {
    console.error(`${name}: ${e.message}`);
    return e.exitCode ?? 1;
  } finally {
    if (connected) await client.end();
  }
  return 0;
}
