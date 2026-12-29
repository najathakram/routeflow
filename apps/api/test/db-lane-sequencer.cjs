// W-3450: `jest --shard=<i>/<n>` shares the DB specs out by measured seconds; by file count one shard of three took
// 35 min and another 14. A run without --shard is untouched.
const path = require("node:path");
// npm nests jest's own packages under jest, so they do not resolve from here by name.
const fromJest = { paths: [path.dirname(require.resolve("jest/package.json"))] };
const Sequencer = require(require.resolve("@jest/test-sequencer", fromJest)).default;

// In EVERY shard, each running its own n-th of the tests (db-lane-environment.cjs). Only for a file whose tests
// do not lean on each other: this one seeds a tenant per test.
const SPLIT = "invoices/correction/mirror-door.db.spec.ts";

// Seconds in the "PASS <file> (N s)" lines of a CI run. A stale number costs balance, never a test.
const SECONDS = {
  "invoices/typed-beside-short-line.db.spec.ts": 250,
  "invoices/correction/unit-added.db.spec.ts": 205,
  "inventory/stock-today.db.spec.ts": 171,
  "invoices/order-discount-share.db.spec.ts": 126,
  "billing/price-own-plan.w3058.db.spec.ts": 120,
  "orders/held-short-counts.db.spec.ts": 113,
  "returns/cash-left.db.spec.ts": 83,
  "orders/invoice-led-unit-line.db.spec.ts": 81,
  "common/e2e-seed-fixtures.db.spec.ts": 78,
  "invoices/invoice-save-one-tx.db.spec.ts": 70,
  "orders/box-line-keeps-pack.db.spec.ts": 64,
  "returns/returns-lock-order-deadlock.db.spec.ts": 63,
  "catalog-copy/catalog-copy.db.spec.ts": 48,
  "vendor-bills/po-row-busy-retry.db.spec.ts": 44,
  "collections/follow-up-worklist.db.spec.ts": 41,
  "invoices/nightly-checks.db.spec.ts": 40,
  "orders/counter-sale/pickup-complete.complete-at-counter.db.spec.ts": 37,
  "invoices/correction/invoice-first-stock.db.spec.ts": 33,
  "invoices/correction/void-sale.db.spec.ts": 31,
  "regulated/credit-reversal-room-a4.db.spec.ts": 31,
  "invoices/repair-b1659-links.db.spec.ts": 29,
  "legacy-import/stage/removal-held-documents.db.spec.ts": 27,
  "orders/deliver-later-sale.db.spec.ts": 26,
};
const REST = 3.3; // the average of all other files, so a new spec needs no entry

const nameOf = (rootDir, file) => path.relative(rootDir, file).replace(/\\/g, "/");

module.exports = class DbLaneSequencer extends Sequencer {
  /** Heaviest first, each to the least loaded shard. Every shard computes the same table, so a file has one home. */
  shard(tests, { shardIndex, shardCount }) {
    const load = Array(shardCount).fill(0);
    return tests
      .map((test) => ({ test, name: nameOf(test.context.config.rootDir, test.path) }))
      .map((f) => ({ ...f, seconds: SECONDS[f.name] ?? REST }))
      .sort((a, b) => b.seconds - a.seconds || (a.name < b.name ? -1 : 1))
      .filter(({ name, seconds }) => {
        if (name === SPLIT) return true;
        const home = load.indexOf(Math.min(...load));
        load[home] += seconds;
        return home === shardIndex - 1;
      })
      .map((f) => f.test);
  }
};
module.exports.isSplit = (rootDir, file) => nameOf(rootDir, file) === SPLIT;
