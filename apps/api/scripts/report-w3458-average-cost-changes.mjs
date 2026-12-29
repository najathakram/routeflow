/**
 * READ-ONLY list for W-3458: which products' average cost would change, and to what, now that the average is worked out
 * from the product's own receipts, read as one story (`src/inventory/ledger-story.ts`)?
 *
 * Nothing changes at the deploy. A listed product gets its new average the next time RouteFlow works it out again (a bill
 * voided, put back or received late, or Recalculate), as one correction dated that day. The owner sees this list first.
 *
 * It uses the compiled reading itself, not a copy: `npm run build -w apps/api` first (an older build is refused). It mirrors
 * `replayProduct`: STANDARD products are left out, and a difference under 0.0001 is none. Two kinds of product are counted
 * too: one whose records don't explain its count (left as it is), and one with a typed cost no row says the unit of ("can't
 * tell": worked out as before this release; it is listed when that alone would change it).
 *
 * NEVER RUN FROM AN IMPLEMENTATION SESSION. It runs against production only with the owner's yes:
 *
 *   railway run --service postgres node apps/api/scripts/report-w3458-average-cost-changes.mjs --business <slug or id> [...]
 *
 * Only the businesses named after `--business` are read, and each is printed by its id. The output names products and their
 * costs, so it stays on the machine that ran it: never in a PR, an issue or the repo.
 *
 * SAFETY: the connection is read-only from its first query, `statement_timeout` and `lock_timeout` cap every query, 200
 * products per page, and only SELECT statements appear below.
 */
import { createRequire } from "module";
import { fileURLToPath } from "url";
import { assertFreshBuild } from "./b562-d2-average-repair.mjs";
import { resolveReportDbUrl } from "./lib/report-db-url.mjs";
const require = createRequire(import.meta.url);
const at = (f) => fileURLToPath(new URL(`../${f}`, import.meta.url));
const SOURCES = [
  "inventory/ledger-story",
  "inventory/fold-ledger",
  "inventory/bill-revert",
  "inventory/costing",
];
for (const f of SOURCES) assertFreshBuild(at(`dist/${f}.js`), [at(`src/${f}.ts`)]);
const { foldStory } = require("../dist/inventory/ledger-story.js");
const { roundMoney } = require("@routeflow/pricing");

const NAME = "report-w3458-average-cost-changes";
const PAGE = 200;
const EPSILON = 0.0001; // AVG_CORRECTION_EPSILON, inventory.service.ts

const BUSINESSES = `SELECT id, slug FROM "Tenant" WHERE id = ANY($1) OR slug = ANY($1)`;
const PRODUCTS = `SELECT p.id, p.name, p."tenantId", p."currentStock" AS stock, p."averageCost" AS avg
  FROM "Product" p
 WHERE p.id > $1 AND p."tenantId" = ANY($2) AND p."costingMethod" <> 'STANDARD'
   AND EXISTS (SELECT 1 FROM "StockMovement" m WHERE m."productId" = p.id)
 ORDER BY p.id LIMIT ${PAGE}`;
const ROWS = `SELECT m."productId", m.id, m.type::text AS type, m.quantity, m."unitCost", m."costValue", m.reference,
       m."avgCostAfter", m.notes, m."reasonNote", m."createdAt" AT TIME ZONE 'UTC' AS "createdAt",
       b."createdAt" AT TIME ZONE 'UTC' AS "billMadeAt"
  FROM "StockMovement" m
  JOIN "Product" p ON p.id = m."productId"
  LEFT JOIN "VendorBill" b ON b."tenantId" = p."tenantId" AND b."billNumber" = m.reference
 WHERE m."productId" = ANY($1) ORDER BY m."effectiveAt", m."createdAt", m.id`;
const ANSWERS = `SELECT "entityId", id, "createdAt" AT TIME ZONE 'UTC' AS at, meta->'reading' AS reading, meta->'to' AS "to",
       meta->'costAnswer' AS "costAnswer"
  FROM "AuditLog" WHERE "entityType" = 'Product' AND action = 'product.pack_introduced' AND "entityId" = ANY($1)
 ORDER BY "createdAt"`;

/** One product: its average now and what the next recalculation gives; null when nothing would change. */
function compare(product, next) {
  if (next.unplaceableAtStock != null || next.avg == null || !next.hasCostfulHistory) return null;
  const now = product.avg == null ? null : Number(product.avg);
  const avg = Number(next.avg);
  if (now != null && Math.abs(avg - now) < EPSILON) return null;
  return {
    ...{
      business: product.tenantId,
      product: product.name,
      pieces: Number(product.stock),
      now,
      avg,
    },
    stockValueChange: roundMoney(Number(product.stock) * (avg - (now ?? 0))),
    cantTell: next.unsure,
  };
}

async function main() {
  const i = process.argv.indexOf("--business");
  const named = i < 0 ? [] : process.argv.slice(i + 1);
  if (!named.length || named.some((n) => n.startsWith("-")))
    throw new Error(
      "name the businesses to read: --business <slug or id> [...]. Nothing was read.",
    );
  const connectionString = resolveReportDbUrl(NAME);
  if (!connectionString) process.exit(2);
  const { Client } = require("pg");
  const client = new Client({ connectionString });
  const changes = [];
  let [read, gaps, cantTell] = [0, 0, 0];
  try {
    await client.connect();
    await client.query("SET default_transaction_read_only = on");
    await client.query("SET statement_timeout = '45s'");
    await client.query("SET lock_timeout = '5s'");
    const { rows: found } = await client.query(BUSINESSES, [named]);
    const missing = named.filter((n) => !found.some((t) => t.id === n || t.slug === n));
    if (missing.length)
      throw new Error(`no such business: ${missing.join(", ")}. Nothing was read.`);
    for (let cursor = ""; ;) {
      const { rows: products } = await client.query(PRODUCTS, [cursor, found.map((t) => t.id)]);
      if (products.length === 0) break;
      cursor = products.at(-1).id;
      const ids = [products.map((p) => p.id)];
      const rows = Map.groupBy((await client.query(ROWS, ids)).rows, (m) => m.productId);
      const answers = Map.groupBy((await client.query(ANSWERS, ids)).rows, (a) => a.entityId);
      for (const p of products) {
        read += 1;
        const opts = { isStandard: false, averageCost: p.avg };
        const next = foldStory(rows.get(p.id) ?? [], answers.get(p.id) ?? [], opts);
        if (!next.stock.eq(p.stock)) {
          gaps += 1;
          continue;
        }
        if (next.unsure) cantTell += 1;
        const change = compare(p, next);
        if (change) changes.push(change);
      }
    }
  } finally {
    await client.end().catch(() => {});
  }
  changes.sort((x, y) => Math.abs(y.stockValueChange) - Math.abs(x.stockValueChange));
  console.table(changes);
  console.log(
    `${changes.length} of ${read} products would change. ${gaps} are left as they are, because their records don't explain their count. For ${cantTell} the records can't tell what a typed cost was for: worked out as before this release.`,
  );
}

main().catch((e) => {
  console.error(`${NAME}: ${e.message}`);
  process.exit(1);
});
