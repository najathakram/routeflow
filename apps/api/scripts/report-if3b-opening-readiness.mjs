/**
 * READ-ONLY readiness counts for IF-3b (panel 2026-12-03 if3b-post-opening-items, owner box 1): (a) opening batches
 * (with an OPEN_ITEMS file) by status, and how many are CONFIRMED; (b) issue codes on live opening batches; (c) staged
 * rows whose key changes under PR 2's normaliser (trim, collapse inner spaces, lower-case), by batch status; (d) staged
 * rows with a transaction id; (e) confirmed import bindings (expected 0). Integers only, no name, slug or id; one READ
 * ONLY transaction, rolled back. `--tenant <slug>` scopes to one test business (assertTestTenant first). The lead runs
 * the all-business count, never an implementation session: railway run --service postgres node <this file> [--json]
 */
import { createRequire } from "module";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { assertTestTenant, isTestTenant } from "../../../scripts/lib/test-tenants.cjs";
import { maskHost } from "./lib/count-report-shared.mjs";
import { resolveReportDbUrl } from "./lib/report-db-url.mjs";

const NAME = "report-if3b-opening-readiness";
const STATUSES = ["UPLOADED", "PARSING", "STAGED", "CONFIRMED", "DISCARDED", "FAILED"];
const CODES = ["OPEN_ITEM_DUPLICATE", "BLANK_DOCUMENT_NUMBER", "UNKNOWN_CUSTOMER"];
const OPENING = `EXISTS (SELECT 1 FROM "LegacyImportFile" f WHERE f."batchId" = b.id AND f.kind = 'OPEN_ITEMS')`;
const NUM = `substr(d."sourceKey", strpos(d."sourceKey", ':') + 1)`;
/** Group -> SQL; every row is { k, n }. `{S:x}` is where the business scope on alias x goes. */
const QUERIES = {
  a: `SELECT b.status AS k, COUNT(*)::int AS n FROM "LegacyImportBatch" b WHERE ${OPENING} {S:b} GROUP BY b.status`,
  b: `SELECT i.code AS k, COUNT(*)::int AS n FROM "LegacyImportIssue" i JOIN "LegacyImportBatch" b ON b.id = i."batchId"
      WHERE i.code IN ('${CODES.join("','")}') AND b.status NOT IN ('DISCARDED', 'FAILED') AND ${OPENING} {S:i}
      GROUP BY i.code`,
  c: `SELECT b.status AS k, COUNT(*)::int AS n FROM "LegacySalesDocument" d JOIN "LegacyImportBatch" b ON b.id = d."batchId"
      WHERE ${NUM} <> lower(regexp_replace(btrim(${NUM}), '[[:space:]]+', ' ', 'g')) {S:d} GROUP BY b.status`,
  d: `SELECT 'all' AS k, COUNT(*)::int AS n FROM "LegacySalesDocument" d WHERE d."sourceTxnId" IS NOT NULL {S:d}`,
  e: `SELECT 'all' AS k, COUNT(*)::int AS n FROM "ImportExternalRef" r WHERE r."confirmedAt" IS NOT NULL {S:r}`,
};

/** The five groups as integers. `db` is a connected pg client (or anything with `query(sql, params)`). */
export async function report(db, { tenantSlug } = {}) {
  if (tenantSlug !== undefined) assertTestTenant(tenantSlug, NAME);
  try {
    await db.query("BEGIN READ ONLY");
    await db.query("SET LOCAL statement_timeout = '45s'");
    let params = [];
    if (tenantSlug !== undefined) {
      const { rows } = await db.query(`SELECT id FROM "Tenant" WHERE slug = $1`, [tenantSlug]);
      if (rows.length !== 1) throw new Error("no such test business");
      params = [rows[0].id];
    }
    const got = {};
    for (const [group, sql] of Object.entries(QUERIES)) {
      const scoped = sql.replace(/\{S:(\w)\}/, (_, a) =>
        params.length ? `AND ${a}."tenantId" = $1` : "",
      );
      const { rows } = await db.query(scoped, params);
      got[group] = Object.fromEntries(rows.map((r) => [String(r.k), Number(r.n)]));
    }
    const out = {};
    for (const s of STATUSES) out[`a_opening_batches_${s}`] = got.a[s] ?? 0;
    out.a_confirmed_with_open_items = got.a.CONFIRMED ?? 0;
    for (const c of CODES) out[`b_issue_${c}`] = got.b[c] ?? 0;
    for (const s of STATUSES) out[`c_key_changes_${s}`] = got.c[s] ?? 0;
    out.d_rows_with_txn_id = got.d.all ?? 0;
    out.e_confirmed_bindings = got.e.all ?? 0;
    return out;
  } finally {
    await db.query("ROLLBACK").catch(() => {});
  }
}

async function main(argv) {
  let json = false;
  let tenantSlug;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--json") json = true;
    else if (argv[i] === "--tenant") tenantSlug = argv[++i] ?? "";
    else return refuse(`unknown argument ${argv[i]} (read only, counts only)`);
  }
  if (tenantSlug !== undefined && !isTestTenant(tenantSlug)) return refuse("not a test tenant");
  const url = resolveReportDbUrl(NAME, { log: () => {} });
  if (!url) return refuse("no database connection is set in the environment");
  console.error(`${NAME}: target ${maskHost(url)} (READ ONLY)`);
  const { Client } = createRequire(import.meta.url)("pg");
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    const out = await report(client, { tenantSlug });
    if (json) console.log(JSON.stringify(out, null, 2));
    else for (const [k, v] of Object.entries(out)) console.log(`${k}: ${v}`);
  } finally {
    await client.end().catch(() => {});
  }
}

function refuse(why) {
  console.error(`${NAME}: refusing, ${why}`);
  process.exitCode = 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(`${NAME}: failed (${e && e.code ? e.code : "error"}); nothing was written`);
    process.exitCode = 1;
  });
}
