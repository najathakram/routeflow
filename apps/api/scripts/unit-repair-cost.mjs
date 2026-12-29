// W-2135 PR 4 — the unit-repair runner, COST ONLY (panel decision 2026-12-15, section A). Owner-run, ONE TENANT per plan.
//
// A bill line booked at a BOX price as if it were a PIECE price leaves the product's per-piece average about unitsPerBox
// too high. The plan replays each boxed AVCO product's real ledger through the app's own fold with those PURCHASE rows
// read per piece, and appends ONE COST_BASIS input per product (reference UNIT-REPAIR:<planHash>, dated now), then runs
// the app's own replay. HIGH-confidence products only; LOW are listed, never written. No stock, StockMovement,
// StockLot, bill, invoice, credit note, payment or price row is changed.
//
// A hand-set cost (a Set cost the person typed) within 10% of unitsPerBox x the replayed piece cost is read as a BOX
// price and listed in its own section "hand-set, read as box price" (old, new per piece, per box). It is written only
// when its product id follows --confirm-hand-set. A hand-set cost that is not close is kept and listed as "kept".
//
// It runs the app's compiled code (dist/inventory/unit-repair/unit-repair-runner.js): build first (npm run build -w apps/api).
//
//   railway run --service postgres node apps/api/scripts/unit-repair-cost.mjs --tenant <slug> [--products <id,id>]
//   node apps/api/scripts/unit-repair-cost.mjs --local --tenant <slug>
//   node apps/api/scripts/unit-repair-cost.mjs --self-test
//
// DRY-RUN IS THE DEFAULT (a default_transaction_read_only session) and saves a hashed plan. APPLY replays a SAVED plan:
//   node apps/api/scripts/unit-repair-cost.mjs --apply --plan <file> --confirm-plan <hash> --guard-sha <sha> \
//     --backup-taken [--confirm-hand-set <id> <id> ...] [--local] [--live-tenant-override --confirm "APPLY <n> PRODUCTS"] \
//     [--allow-protected <tenantId>]
// The gates are the d2 repair's (b562-d2-average-repair.mjs, imported from it): plan hash, guard sha, fresh build, DB
// fingerprint, live-tenant override with type-back, protected tenants, --backup-taken; inside, each product is locked and
// re-derived and a changed one refuses before anything is written. A second apply of the same plan writes nothing.
// UNDO: apply records every appended row id in the plan file. `--reverse --plan <file> --confirm-plan <hash> ...` (same
// gates) appends mirror COST_BASIS rows (UNIT-REPAIR:REVERSE:<hash>) through the same writer and lets the app's replay give the old average; nothing is deleted; add `--dry-run` to check and write nothing.
// Exit: 0 ok · 1 refused (nothing written) · 2 error.
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";
import { isTestTenant } from "../../../scripts/lib/test-tenants.cjs";
import guard from "./lib/live-target-guard.cjs";
import protectedSlugsLib from "./lib/protected-slugs.cjs";
import { redactUrl } from "./lib/railway-db-url.mjs";
import {
  assertFreshBuild,
  fingerprint,
  livePhrase,
  readOnlyUrl,
  resolveTarget,
  verifyGuardSha,
} from "./b562-d2-average-repair.mjs";

const { confirmProtectedOverride, hasBackupAttestation, protectedTenantIds, refuseRetiredFlags } =
  guard;
const { loadProtectedSlugs } = protectedSlugsLib;

const TAG = "unit-repair";
const HERE = dirname(fileURLToPath(import.meta.url));
const API = resolve(HERE, "..");
const REPO_ROOT = resolve(API, "../..");
const RUNNER = resolve(API, "dist/inventory/unit-repair/unit-repair-runner.js");
const RUNNER_SOURCES = [
  "src/inventory/unit-repair/unit-repair-runner.ts",
  "src/inventory/unit-repair/unit-repair.ts",
  "src/inventory/fold-ledger.ts",
  "src/inventory/ledger-story.ts",
  "src/inventory/inventory.service.ts",
].map((f) => resolve(API, f));

const argOf = (name) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const refuse = (msg) => Object.assign(new Error(msg), { refuse: true });

/** Pure: the ids after a flag, up to the next `--flag`; commas split too. */
export function idsAfter(argv, flag) {
  const i = argv.indexOf(flag);
  if (i < 0) return [];
  const out = [];
  for (const a of argv.slice(i + 1)) {
    if (a.startsWith("--")) break;
    out.push(...a.split(",").filter(Boolean));
  }
  return out;
}

/** Pure: the reverse line for one product (W-2190: a dry run appends nothing, so it must not say "append 0"). */
export function reverseLine(r, dry) {
  const what = r.alreadyReversed
    ? "already reversed, nothing to append"
    : dry
      ? "would append 1 mirror row, plus 1 correction row if the replay needs one"
      : `appended ${r.appendedIds.length} row(s)`;
  return `  ${r.productId}  ${what}, average back to ${r.averageCost}`;
}

async function loadRunner() {
  assertFreshBuild(RUNNER, RUNNER_SOURCES, statSync);
  return import(pathToFileURL(RUNNER).href);
}

const writePlanFile = (file, saved) => writeFileSync(file, JSON.stringify(saved, null, 2));

async function dryRun() {
  const tenantSlug = argOf("--tenant");
  if (!tenantSlug) {
    console.error(`${TAG}: --tenant is required (one tenant per plan)`);
    return 1;
  }
  const productIds = argOf("--products")?.split(",").filter(Boolean);
  const url = await resolveTarget();
  const fp = await fingerprint(url, tenantSlug);
  console.log(`${TAG}: target ${redactUrl(url)} DRY-RUN (tenant ${fp.tenantId})`);
  process.env.DATABASE_URL = readOnlyUrl(url);
  const runner = await loadRunner();
  const plan = await runner.runUnitRepairPlan({ tenantId: fp.tenantId, productIds });
  const saved = {
    generatedAt: new Date().toISOString(),
    fingerprint: { database: fp.database, tenantId: fp.tenantId },
    planHash: plan.planHash,
    entries: plan.entries,
    low: plan.low,
    kept: plan.kept,
    skipped: plan.skipped,
    unaffected: plan.unaffected,
  };
  const dir = argOf("--out")
    ? resolve(argOf("--out"))
    : resolve(REPO_ROOT, "local-assets/handoff", new Date().toISOString().slice(0, 10));
  mkdirSync(dir, { recursive: true });
  const file = resolve(dir, `unit-repair-plan-${Date.now()}.json`);
  writePlanFile(file, saved);

  const plain = plan.entries.filter((e) => !e.handSet);
  const hand = plan.entries.filter((e) => e.handSet);
  console.log(`\n${TAG}: ${plain.length} product(s) to repair (per-piece average, old -> new)`);
  for (const e of plain.slice(0, 200)) {
    console.log(
      `  ${e.productId}  ${e.averageCost} -> ${e.newAverageCost}  (${e.boxRows} box-cost row(s))`,
    );
  }
  console.log(
    `\nhand-set, read as box price: ${hand.length} (written only with --confirm-hand-set <id>)`,
  );
  for (const e of hand) {
    const h = e.handSet;
    console.log(
      `  ${e.productId}, ${e.unitsPerBox} per box: typed ${h.perBox} (per box), bills' piece cost ${h.replayedPieceCost}, old average ${h.old}, new per piece ${e.newAverageCost}` +
        `\n    typed ${h.perBox} = ${e.unitsPerBox} x bills' ${h.replayedPieceCost}, read as a box price`,
    );
  }
  console.log(`\nkept (a hand-set cost that is not close to a box price): ${plan.kept.length}`);
  for (const k of plan.kept.slice(0, 200)) {
    console.log(`  ${k.productId}  kept ${k.value}  (replayed piece cost ${k.replayedPieceCost})`);
  }
  console.log(`\nLOW confidence, listed and never written: ${plan.low.length}`);
  for (const l of plan.low.slice(0, 200)) {
    console.log(
      `  ${l.productId}  ${l.reasons.join("|")}` +
        (l.detail
          ? `: ${l.unitsPerBox} per box, typed ${l.typed}, bills' piece cost ${l.replayedPieceCost}, old average ${l.old}; ${l.detail}; check the Set cost in the app`
          : ""),
    );
  }
  const bySkip = plan.skipped.reduce((m, s) => ({ ...m, [s.reason]: (m[s.reason] ?? 0) + 1 }), {});
  console.log(
    `\nskipped: ${JSON.stringify(bySkip)}; boxed products with no box-cost row and no box-price Set cost: ${plan.unaffected}`,
  );
  console.log(`\nplan: ${file}\nplan hash: ${plan.planHash}`);
  if (plan.entries.length > 0) {
    console.log(
      `\nto apply: node ${resolve(HERE, "unit-repair-cost.mjs")} --apply --plan ${file} --confirm-plan ${plan.planHash} --guard-sha <sha> --backup-taken`,
    );
  }
  return 0;
}

/** The DB fingerprint gate every mode shares: the same database and tenant as the dry run. Returns the tenant row. */
async function checkFingerprint(client, saved) {
  const db = (await client.query("SELECT current_database() AS db")).rows[0].db;
  const tenant = (
    await client.query('SELECT id, slug FROM "Tenant" WHERE id = $1', [saved.fingerprint.tenantId])
  ).rows[0];
  if (db !== saved.fingerprint.database || !tenant) {
    throw refuse("DB fingerprint changed since the dry run (database or tenant differ)");
  }
  return tenant;
}

/** The gates apply and a real reverse share. Returns the resolved tenant id. */
async function gates(saved, confirmPlan, phraseCount, runner) {
  const guardSha = argOf("--guard-sha");
  if (!confirmPlan || !guardSha || !hasBackupAttestation(process.argv, "--backup-taken")) {
    throw refuse("--plan, --confirm-plan, --guard-sha and --backup-taken are required");
  }
  verifyGuardSha(guardSha);
  if (saved.planHash !== confirmPlan || runner.planHashOf(saved.entries) !== confirmPlan) {
    throw refuse("--confirm-plan does not match the plan file's hash");
  }
  const url = await resolveTarget();
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const tenant = await checkFingerprint(client, saved);
    if (!isTestTenant(tenant.slug)) {
      const phrase = livePhrase(phraseCount);
      if (!process.argv.includes("--live-tenant-override") || argOf("--confirm") !== phrase) {
        throw refuse(`a LIVE tenant: pass --live-tenant-override --confirm "${phrase}"`);
      }
    }
    const protectedIds = await protectedTenantIds(client, loadProtectedSlugs(process.env, url));
    if (protectedIds.includes(tenant.id)) {
      await confirmProtectedOverride({ tenantId: tenant.id, argv: process.argv }).catch((e) => {
        throw refuse(e.message);
      });
    }
    console.log(`${TAG}: target ${redactUrl(url)} (${phraseCount} product(s))`);
    process.env.DATABASE_URL = url;
    return tenant.id;
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function apply() {
  refuseRetiredFlags(process.argv);
  const planFile = argOf("--plan");
  if (!planFile) throw refuse("--apply needs --plan");
  const saved = JSON.parse(readFileSync(planFile, "utf8"));
  if (saved.applied?.complete) {
    console.log(
      `${TAG}: this plan was already applied (${saved.applied.rows.length} product(s)); nothing written`,
    );
    return 0;
  }
  if (saved.reversedAt) throw refuse("this plan was applied and then reversed: take a new dry run");
  if (!saved.entries.length) throw refuse("the plan repairs nothing");
  const confirmHandSet = idsAfter(process.argv, "--confirm-hand-set");
  const selected = saved.entries.filter((e) => !e.handSet || confirmHandSet.includes(e.productId));
  const runner = await loadRunner();
  const tenantId = await gates(saved, argOf("--confirm-plan"), selected.length, runner);
  const rows = saved.applied?.rows ?? [];
  saved.applied = { at: new Date().toISOString(), complete: false, rows };
  const result = await runner.runUnitRepairApply({
    tenantId,
    planHash: saved.planHash,
    entries: saved.entries,
    confirmHandSet,
    onApplied: (a) => {
      rows.push(a);
      writePlanFile(planFile, saved);
    },
  });
  saved.applied.complete = true;
  writePlanFile(planFile, saved);
  console.log(
    `${TAG}: committed ${result.applied.length} product(s) (UNIT-REPAIR:${saved.planHash}); already applied ${result.alreadyApplied.length}; hand-set skipped without confirmation ${result.skippedHandSet.length}`,
  );
  for (const a of result.applied)
    console.log(`  ${a.productId}  ${a.averageCostBefore} -> ${a.averageCostAfter}`);
  console.log(`appended row ids are recorded in ${planFile}`);
  return 0;
}

async function reverse() {
  refuseRetiredFlags(process.argv);
  const planFile = argOf("--plan");
  if (!planFile) throw refuse("--reverse needs --plan");
  const saved = JSON.parse(readFileSync(planFile, "utf8"));
  if (!saved.applied?.rows?.length) throw refuse("the plan file records no applied rows");
  if (saved.reversedAt) {
    console.log(`${TAG}: already reversed; nothing written`);
    return 0;
  }
  const dry = process.argv.includes("--dry-run");
  const runner = await loadRunner();
  let tenantId;
  if (dry) {
    const url = await resolveTarget();
    const client = new pg.Client({ connectionString: readOnlyUrl(url) });
    await client.connect();
    try {
      tenantId = (await checkFingerprint(client, saved)).id;
    } finally {
      await client.end().catch(() => undefined);
    }
    process.env.DATABASE_URL = url;
  } else {
    tenantId = await gates(saved, argOf("--confirm-plan"), saved.applied.rows.length, runner);
  }
  const out = await runner.runUnitRepairReverse({
    tenantId,
    planHash: saved.planHash,
    applied: saved.applied.rows,
    dryRun: dry,
  });
  for (const r of out) console.log(reverseLine(r, dry));
  if (dry) {
    console.log(`${TAG}: reverse dry run, ${out.length} product(s) checked; nothing written`);
  } else {
    saved.reversedAt = new Date().toISOString();
    saved.reversed = { rows: out };
    writePlanFile(planFile, saved);
    console.log(`${TAG}: reversed ${out.length} product(s)`);
  }
  return 0;
}

/** --self-test: the pure helpers, no database, no build. */
function selfTest() {
  const cases = [
    [
      "ids after a flag",
      idsAfter(["--x", "--confirm-hand-set", "a", "b,c", "--y", "d"], "--confirm-hand-set").join(),
      "a,b,c",
    ],
    ["no flag, no ids", idsAfter(["--x"], "--confirm-hand-set").length, 0],
    ["type-back phrase", livePhrase(3), "APPLY 3 PRODUCTS"],
    [
      "reverse line: dry",
      reverseLine(
        { productId: "p", alreadyReversed: false, appendedIds: [], averageCost: "1" },
        true,
      ),
      "  p  would append 1 mirror row, plus 1 correction row if the replay needs one, average back to 1",
    ],
    [
      "reverse line: already",
      reverseLine(
        { productId: "p", alreadyReversed: true, appendedIds: [], averageCost: "1" },
        true,
      ),
      "  p  already reversed, nothing to append, average back to 1",
    ],
    [
      "reverse line: real",
      reverseLine(
        { productId: "p", alreadyReversed: false, appendedIds: ["a", "b"], averageCost: "1" },
        false,
      ),
      "  p  appended 2 row(s), average back to 1",
    ],
  ];
  let failed = 0;
  for (const [name, got, want] of cases) {
    const ok = got === want;
    if (!ok) failed += 1;
    console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` (got ${JSON.stringify(got)})`}`);
  }
  console.log(
    failed ? `${TAG} self-test: ${failed} FAILED` : `${TAG} self-test: all ${cases.length} passed`,
  );
  return failed ? 1 : 0;
}

async function main() {
  if (process.argv.includes("--self-test")) return selfTest();
  try {
    if (process.argv.includes("--reverse")) return await reverse();
    return process.argv.includes("--apply") ? await apply() : await dryRun();
  } catch (e) {
    console.error(`${TAG}: ${e.message}${e.refuse ? " -- nothing was written" : ""}`);
    return e.refuse ? 1 : 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
