/**
 * READ-ONLY list for W-3458: which products' average cost would change, and to what, now that the average is worked out
 * from the product's own receipts, read as one story (`src/inventory/ledger-story.ts`)?
 *
 * Nothing changes at the deploy. A listed product gets its new average the next time RouteFlow works it out again (a bill
 * voided, put back or received late, or Recalculate), as one correction dated that day. The owner sees this list first.
 *
 * It uses the compiled reading itself, not a copy: `npm run build -w apps/api` first. It mirrors `replayProduct`: STANDARD
 * products are left out, a product whose records don't explain its count is only counted, and so is a difference under 0.0001.
 *
 * NEVER RUN FROM AN IMPLEMENTATION SESSION. It runs against production only with the owner's yes:
 *
 *   railway run --service postgres node apps/api/scripts/report-w3458-average-cost-changes.mjs [--json]
 *
 * The output names products and their costs, so it stays on the machine that ran it: never in a PR, an issue or the repo.
 *
 * SAFETY: the connection is read-only from its first query, `statement_timeout` and `lock_timeout` cap every query, 200
 * products per page, and only SELECT statements appear below.
 */
import { createRequire } from "module";
import { resolveReportDbUrl } from "./lib/report-db-url.mjs";
const require = createRequire(import.meta.url);
const { foldStory } = require("../dist/inventory/ledger-story.js");
const { foldLedger } = require("../dist/inventory/fold-ledger.js");
const { roundMoney } = require("@routeflow/pricing");

const NAME = "report-w3458-average-cost-changes";
const PAGE = 200;
const EPSILON = 0.0001; // AVG_CORRECTION_EPSILON, inventory.service.ts

const PRODUCTS = `SELECT p.id, p.name, t.slug, p."currentStock" AS stock, p."averageCost" AS avg
  FROM "Product" p JOIN "Tenant" t ON t.id = p."tenantId"
 WHERE p.id > $1 AND p."costingMethod" <> 'STANDARD'
   AND EXISTS (SELECT 1 FROM "StockMovement" m WHERE m."productId" = p.id)
 ORDER BY p.id LIMIT ${PAGE}`;
const ROWS = `SELECT "productId", id, type::text AS type, quantity, "unitCost", "costValue", reference, "avgCostAfter", notes,
       "reasonNote", "createdAt" AT TIME ZONE 'UTC' AS "createdAt"
  FROM "StockMovement" WHERE "productId" = ANY($1) ORDER BY "effectiveAt", "createdAt", id`;
const ANSWERS = `SELECT "entityId", id, "createdAt" AT TIME ZONE 'UTC' AS at, meta->'reading' AS reading, meta->'to' AS "to",
       meta->'costAnswer' AS "costAnswer"
  FROM "AuditLog" WHERE "entityType" = 'Product' AND action = 'product.pack_introduced' AND "entityId" = ANY($1)
 ORDER BY "createdAt"`;

/** One product: its average now and what the next recalculation gives; null when nothing would change. */
function compare(product, rows, answers) {
  const opts = { isStandard: false, averageCost: product.avg };
  const next = foldStory(rows, answers, opts);
  if (!next.stock.eq(product.stock)) return "gap";
  if (next.unplaceableAtStock != null || next.avg == null || !next.hasCostfulHistory) return null;
  const now = product.avg == null ? null : Number(product.avg);
  const avg = Number(next.avg);
  if (now != null && Math.abs(avg - now) < EPSILON) return null;
  const before = foldLedger(rows, opts).avg;
  return {
    ...{ business: product.slug, product: product.name, pieces: Number(product.stock), now, avg },
    stockValueChange: roundMoney(Number(product.stock) * (avg - (now ?? 0))),
    // false: the release before this one would have corrected it to the same figure too.
    fromThisChange: before == null || Math.abs(Number(before) - avg) >= EPSILON,
  };
}

async function main() {
  const connectionString = resolveReportDbUrl(NAME);
  if (!connectionString) process.exit(2);
  const { Client } = require("pg");
  const client = new Client({ connectionString });
  const changes = [];
  const counts = { products: 0, recordsDoNotExplainTheCount: 0 };
  try {
    await client.connect();
    await client.query("SET default_transaction_read_only = on");
    await client.query("SET statement_timeout = '45s'");
    await client.query("SET lock_timeout = '5s'");
    for (let cursor = ""; ;) {
      const { rows: products } = await client.query(PRODUCTS, [cursor]);
      if (products.length === 0) break;
      cursor = products.at(-1).id;
      const ids = [products.map((p) => p.id)];
      const rows = Map.groupBy((await client.query(ROWS, ids)).rows, (m) => m.productId);
      const answers = Map.groupBy((await client.query(ANSWERS, ids)).rows, (a) => a.entityId);
      for (const p of products) {
        counts.products += 1;
        const change = compare(p, rows.get(p.id) ?? [], answers.get(p.id) ?? []);
        if (change === "gap") counts.recordsDoNotExplainTheCount += 1;
        else if (change) changes.push(change);
      }
    }
  } finally {
    await client.end().catch(() => {});
  }
  changes.sort((x, y) => Math.abs(y.stockValueChange) - Math.abs(x.stockValueChange));
  if (process.argv.includes("--json")) console.log(JSON.stringify({ ...counts, changes }, null, 2));
  else {
    console.table(changes);
    console.log(
      `${changes.length} of ${counts.products} products would change; ${counts.recordsDoNotExplainTheCount} are left as they are, because their records don't explain their count.`,
    );
  }
}

main().catch((e) => {
  console.error(`${NAME}: ${e.message}`);
  process.exit(1);
});
