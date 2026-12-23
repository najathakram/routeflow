/**
 * READ-ONLY census for W-1496 T3a (SA-1550 #8): what the COUNTER stamp (folder 20261206000300) and the role tables will meet. The
 * lead runs it under the standing read-only yes for number-only reads, and records the result in Ops. Five queries, run one at a time,
 * every one split by tenant class (`test` = an approved test tenant, `live` = any other tenant, `no_tenant` = a user with no tenant;
 * the classification is `scripts/lib/test-tenants.cjs`, passed in as parameters) and, where it makes sense, by role:
 *   Q1  per class and role: users, users whose deny list has ORDERS (expected 0), the two Counter-split counts (W-2229: ORDERS denied with COUNTER held, COUNTER denied with ORDERS held), users whose list is not the default {BAD_DEBT}
 *   Q2  per class: distinct deny-list shapes other than {} and {BAD_DEBT}: the groups named, and how many users hold each shape
 *   Q3  per class: users with a non-default deny list, operators and non-operators told apart
 *   Q4  users with a NULL tenantId, per role
 *   Q5  per class: tenants with a saved nav layout (SystemConfig key settings.navLayout, non-blank)
 * The output is counts and group names only: the SQL selects no id, email, name, username, slug or tenant id, and there is no tenant
 * argument (it counts across every business, as the stamp will). A non-zero ORDERS count on a live tenant stops T3a (back to the SA).
 *
 *   railway run --service postgres node apps/api/scripts/census-operator-deny-lists-w1496.mjs
 *   optional: --timeout-s=<1-1800, default 120>  (statement timeout for each query)
 *
 * SAFETY: the session is read-only before any query (`default_transaction_read_only = on`, confirmed with SHOW, exit 2 otherwise)
 * and each query runs in its own BEGIN READ ONLY ... ROLLBACK; `statement_timeout` is set; SELECTs only. The target (redacted) goes
 * to stderr, the JSON to stdout. DATABASE_URL comes from the environment. NEVER RUN FROM AN IMPLEMENTATION SESSION AGAINST
 * PRODUCTION.
 */
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { resolveReportDbUrl } from "./lib/report-db-url.mjs";

const require = createRequire(import.meta.url);
const { TEST_TENANT_SLUGS, TEST_TENANT_PATTERN } = require("../../../scripts/lib/test-tenants.cjs");
const NAME = "census-operator-deny-lists-w1496";
export const DEFAULT_TIMEOUT_S = 120;

/** The test-tenant classification as query parameters ($1 = exact slugs, $2 = pattern source); never printed. */
export function classParams() {
  return [[...TEST_TENANT_SLUGS], TEST_TENANT_PATTERN.source];
}

export const CENSUS_SQL = String.raw`-- W-1496 T3a census. SELECT only, for a read-only session. Counts and group names only: no id, email, name, username, slug or tenant id.
-- Q1 per class and role: users, ORDERS denied, ORDERS denied with COUNTER held, COUNTER denied with ORDERS held (W-2229), not the default {BAD_DEBT}
SELECT
  CASE WHEN t.id IS NULL THEN 'no_tenant' WHEN t.slug = ANY($1::text[]) OR t.slug ~ $2::text THEN 'test' ELSE 'live' END AS tenant_class,
  u.role::text AS role,
  count(*) AS users,
  count(*) FILTER (WHERE 'ORDERS' = ANY(u."deniedPermissionGroups"::text[])) AS orders_denied,
  count(*) FILTER (WHERE 'ORDERS' = ANY(u."deniedPermissionGroups"::text[]) AND NOT ('COUNTER' = ANY(u."deniedPermissionGroups"::text[]))) AS orders_denied_counter_held,
  count(*) FILTER (WHERE 'COUNTER' = ANY(u."deniedPermissionGroups"::text[]) AND NOT ('ORDERS' = ANY(u."deniedPermissionGroups"::text[]))) AS counter_denied_orders_held,
  count(*) FILTER (WHERE NOT (u."deniedPermissionGroups"::text[] @> ARRAY['BAD_DEBT']::text[] AND u."deniedPermissionGroups"::text[] <@ ARRAY['BAD_DEBT']::text[])) AS not_default
FROM "User" u
LEFT JOIN "Tenant" t ON t.id = u."tenantId"
WHERE u."deletedAt" IS NULL
GROUP BY tenant_class, role
ORDER BY tenant_class, role;
-- Q2 per class: distinct deny-list shapes other than {} and {BAD_DEBT}
SELECT
  CASE WHEN t.id IS NULL THEN 'no_tenant' WHEN t.slug = ANY($1::text[]) OR t.slug ~ $2::text THEN 'test' ELSE 'live' END AS tenant_class,
  (SELECT string_agg(g, ',' ORDER BY g) FROM unnest(u."deniedPermissionGroups"::text[]) AS g) AS shape,
  count(*) AS users
FROM "User" u
LEFT JOIN "Tenant" t ON t.id = u."tenantId"
WHERE u."deletedAt" IS NULL
  AND cardinality(u."deniedPermissionGroups") > 0
  AND NOT (u."deniedPermissionGroups"::text[] @> ARRAY['BAD_DEBT']::text[] AND u."deniedPermissionGroups"::text[] <@ ARRAY['BAD_DEBT']::text[])
GROUP BY tenant_class, shape
ORDER BY tenant_class, users DESC, shape;
-- Q3 per class: non-default deny lists, operators and non-operators told apart
SELECT
  CASE WHEN t.id IS NULL THEN 'no_tenant' WHEN t.slug = ANY($1::text[]) OR t.slug ~ $2::text THEN 'test' ELSE 'live' END AS tenant_class,
  (u.role::text = 'OPERATOR') AS is_operator,
  count(*) AS users_with_non_default_list
FROM "User" u
LEFT JOIN "Tenant" t ON t.id = u."tenantId"
WHERE u."deletedAt" IS NULL
  AND cardinality(u."deniedPermissionGroups") > 0
  AND NOT (u."deniedPermissionGroups"::text[] @> ARRAY['BAD_DEBT']::text[] AND u."deniedPermissionGroups"::text[] <@ ARRAY['BAD_DEBT']::text[])
GROUP BY tenant_class, is_operator
ORDER BY tenant_class, is_operator;
-- Q4 users with a NULL tenantId, per role
SELECT u.role::text AS role, count(*) AS users_without_tenant
FROM "User" u
WHERE u."deletedAt" IS NULL AND u."tenantId" IS NULL AND $1::text[] IS NOT NULL AND $2::text IS NOT NULL
GROUP BY role
ORDER BY role;
-- Q5 per class: tenants with a saved nav layout
SELECT
  CASE WHEN t.slug = ANY($1::text[]) OR t.slug ~ $2::text THEN 'test' ELSE 'live' END AS tenant_class,
  count(DISTINCT c."tenantId") AS tenants_with_nav_layout
FROM "SystemConfig" c
JOIN "Tenant" t ON t.id = c."tenantId"
WHERE c.key = 'settings.navLayout' AND length(btrim(c.value)) > 0
GROUP BY tenant_class
ORDER BY tenant_class;
`;
export const CENSUS_SQL_SHA256 = createHash("sha256").update(CENSUS_SQL).digest("hex");

export function splitCensusSql(text = CENSUS_SQL) {
  const parts = text.split(/^-- (?=Q\d+ )/m).slice(1);
  return parts.map((p) => ({
    name: p.slice(0, p.indexOf(" ")).toLowerCase(),
    sql: `-- ${p}`.trim(),
  }));
}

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

/** 3 (and a STOP line on `log`) when the verdict says T3a stops; 0 otherwise. */
export function exitCodeFor(verdict, log) {
  if (!verdict.stopT3a) return 0;
  log(
    `STOP: ${verdict.liveOrdersDenied} live user(s) deny ORDERS - T3a goes back to the SA (SA-1550 §8)`,
  );
  return 3;
}

export async function runCensus(client, { timeoutS = DEFAULT_TIMEOUT_S, log = () => {} } = {}) {
  await client.query("SET default_transaction_read_only = on");
  const [{ transaction_read_only: ro }] = (await client.query("SHOW transaction_read_only")).rows;
  if (ro !== "on") throw Object.assign(new Error("session is not read-only"), { exitCode: 2 });
  await client.query(`SET statement_timeout = '${timeoutS}s'`);
  const out = { spec: { sqlSha256: CENSUS_SQL_SHA256 }, timingMs: {} };
  const t0 = Date.now();
  for (const q of splitCensusSql()) {
    const t = Date.now();
    await client.query("BEGIN READ ONLY");
    try {
      out[q.name] = (await client.query(q.sql, classParams())).rows;
    } finally {
      await client.query("ROLLBACK");
    }
    out.timingMs[q.name] = Date.now() - t;
    log(`${NAME}: ${q.name} ${out[q.name].length} rows in ${out.timingMs[q.name]} ms`);
  }
  out.timingMs.total = Date.now() - t0;
  out.verdict = stopVerdict(out.q1);
  out.counterSplit = counterSplitCounts(out.q1);
  return out;
}

/** SA-1550 #8: a non-zero ORDERS deny on a LIVE tenant stops T3a (back to the SA). Sums Q1's live rows. */
export function stopVerdict(q1Rows) {
  const liveOrdersDenied = (q1Rows ?? [])
    .filter((r) => r.tenant_class === "live")
    .reduce((n, r) => n + Number(r.orders_denied), 0);
  return { liveOrdersDenied, stopT3a: liveOrdersDenied > 0 };
}

/**
 * W-2229 (T3b): the two live-operator counts the Counter split makes meaningful, as named numbers. Read-only extras; they never stop
 * anything (`stopVerdict` stays the live ORDERS deny alone). `ordersDeniedCounterHeld` is who an old build lets onto the till
 * though their Selling & orders is off; `counterDeniedOrdersHeld` is who it would hand the till back to.
 */
export function counterSplitCounts(q1Rows) {
  const live = (q1Rows ?? []).filter((r) => r.tenant_class === "live" && r.role === "OPERATOR");
  const sum = (key) => live.reduce((n, r) => n + Number(r[key] ?? 0), 0);
  return {
    ordersDeniedCounterHeld: sum("orders_denied_counter_held"),
    counterDeniedOrdersHeld: sum("counter_denied_orders_held"),
  };
}

async function main(argv) {
  const args = checkArgs(argv);
  if (!args.ok) {
    console.error(`${NAME}: ${args.message}`);
    return 2;
  }
  const url = resolveReportDbUrl(NAME);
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
      console.error(`${NAME}: connect failed (${e.code ?? "no code"})`);
      return 1;
    }
    const census = await runCensus(client, { timeoutS: args.timeoutS, log: console.error });
    console.log(JSON.stringify(census, null, 2));
    const code = exitCodeFor(census.verdict, console.error);
    if (code !== 0) return code;
  } catch (e) {
    console.error(`${NAME}: ${e.message}`);
    return e.exitCode ?? 1;
  } finally {
    if (connected) await client.end();
  }
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (c) => process.exit(c),
    (e) => {
      console.error(e.message);
      process.exit(1);
    },
  );
}
