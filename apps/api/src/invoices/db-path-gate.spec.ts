import * as fs from "fs";
import * as path from "path";

/**
 * Hygiene C1a (F2): an invoices or payments file that opens or joins a transaction (`withAfterCommit(`, `...InTx(`,
 * `tenantTransaction(`, `$transaction(`) is proven only by the real-Postgres specs that the "Migration replay" workflow
 * runs. That workflow is path-filtered, so an edit to such a file alone must match one of its `paths:` or no DB spec
 * runs on the PR. Moving a body out of invoices.service.ts (the C1 split) would otherwise take it off the lane silently.
 *
 * R-962: a move OUT of the scanned folders escaped a folder scan, so the tx files are also pinned by path below. A file
 * that moves anywhere fails until its new path is pinned, and a pinned path must be on a workflow path.
 */
const REPO = path.resolve(__dirname, "../../../..");
const WORKFLOW = path.join(REPO, ".github/workflows/db-migrations.yml");
/** The folders scanned for tx files; each has its own `<folder>/**` glob on the workflow. payments/ is C1b's target. */
const GUARDED = ["apps/api/src/invoices", "apps/api/src/payments"];
const TX_MARKER = /withAfterCommit\(|InTx\(|tenantTransaction\(|\$transaction\(/;

/**
 * Every tx file in the guarded folders today, by path. A move edits this list in the same diff (L-391), and the
 * reader sees where the file went. Add a new tx file here; remove one only when its transaction is gone.
 */
const TX_FILES = [
  "apps/api/src/invoices/correction/mirror-door.ts", // W-2592: the draft restated in the order edit's tx
  "apps/api/src/invoices/correction/sale-header-edit.ts", // W-2580: a sale invoice's own details, saved without a line change
  "apps/api/src/invoices/correction/testing/invoice-led-db-harness.ts",
  "apps/api/src/invoices/correction/take-back-payments.ts", // W-2588: the take-back's money step, on void-sale's tx
  "apps/api/src/invoices/correction/void-sale.ts", // IF-1S.5: the void sale joins the cancel and invoice void in one tenantTransaction
  "apps/api/src/invoices/delivered-reconcile.ts",
  "apps/api/src/invoices/delivery-payment-writer.ts",
  "apps/api/src/invoices/excess-to-credit.ts", // W-1900: the cut's move runs in the caller's tx
  "apps/api/src/invoices/own-credit.ts", // W-2591: a raise uses this invoice's own credit in the caller's tx
  "apps/api/src/invoices/price-return-credit.ts", // W-3907: the memo swap runs in the price change's tx
  "apps/api/src/invoices/restated-money.ts", // W-2591: the money of a restated invoice, in the edit's tx
  "apps/api/src/invoices/payment-row-writer.ts", // W-1503 K2a: the one create door runs in the caller's tx
  "apps/api/src/invoices/written-off-grow.ts", // W-1797: grows the write-off in the caller's tx
  "apps/api/src/invoices/draft-order-restrictions.ts",
  "apps/api/src/invoices/finalize-order-recompute.ts",
  "apps/api/src/invoices/invoice-create-replay.ts",
  "apps/api/src/invoices/invoice-customer-move.ts", // W-1850: the move runs in one tenantTransaction
  "apps/api/src/invoices/invoice-draft-return.ts",
  "apps/api/src/invoices/invoice-payments.ts", // hygiene C1b: the payment write bodies moved here from invoices.service.ts
  "apps/api/src/invoices/invoice-raise-lock.ts", // W-2009: the customer-credit lock of an issued invoice raise
  "apps/api/src/invoices/invoice-send-snapshot.ts",
  "apps/api/src/invoices/kept-credit-paid-out.ts", // W-3415: bills paid-back credit in the undo's tx
  "apps/api/src/invoices/kept-credit-undo.ts", // W-1899: the kept-credit undo runs in the caller's tx
  "apps/api/src/invoices/invoice-addresses.ts", // W-3703: the addresses and their history row in one tenantTransaction
  "apps/api/src/invoices/invoice-staff-note.ts", // W-3530: the note and its history row in one tenantTransaction
  "apps/api/src/invoices/invoice-terms-edit.ts",
  "apps/api/src/invoices/invoice-void-tx.ts",
  "apps/api/src/invoices/invoice-write-off-backfill.ts",
  "apps/api/src/invoices/invoice-write-off.ts",
  "apps/api/src/invoices/invoices.service.ts",
  "apps/api/src/invoices/check-bounce.ts",
  "apps/api/src/invoices/issued-invoice-edit.ts",
  "apps/api/src/invoices/locked-invoice-edit.ts",
  "apps/api/src/invoices/nsf-fee-invoice.ts", // W-1903: the bounce's fee invoice is written in the caller's tx
  "apps/api/src/invoices/order-billing-lock.ts",
  "apps/api/src/invoices/orderless-cut.ts", // W-2600: the paid cut's move runs in the edit's tx
  "apps/api/src/invoices/overdue-sweep.service.ts",
  "apps/api/src/invoices/paid-back-goods.ts", // W-3415: the added goods' invoice is written in the edit's tx
  "apps/api/src/invoices/payment-edit-ref.ts",
  "apps/api/src/invoices/payment-key-status.service.ts",
  "apps/api/src/invoices/payment-void-tx.ts",
  "apps/api/src/invoices/save-with-order.ts", // W-3424: the items save and its order step in one tenantTransaction
  "apps/api/src/invoices/standalone-payment-writer.ts",
  "apps/api/src/invoices/to-collect.ts",
  "apps/api/src/invoices/update-from-order.ts", // B1659 C1: the apply runs in inOrderBillingTx or the caller's tx
];

/** The `on.pull_request.paths` globs of a workflow file (quoted list items, comments skipped). */
function pullRequestPaths(yml: string): string[] {
  const lines = yml.replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex((l) => /^\s+paths:\s*$/.test(l));
  if (start < 0) return [];
  const indent = lines[start].search(/\S/);
  const out: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    if (line.search(/\S/) <= indent) break;
    const m = /^\s*-\s*["']?([^"'#\s]+)["']?\s*$/.exec(line);
    if (m) out.push(m[1]);
  }
  return out;
}

/** GitHub's paths filter: `**` crosses "/", `*` and `?` do not. */
function pathGlob(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === "*" && glob[i + 1] === "*") {
      re += ".*";
      i++;
    } else if (ch === "*") re += "[^/]*";
    else if (ch === "?") re += "[^/]";
    else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

function sources(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out; // payments/ does not exist until C1b
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...sources(p));
    else if (/\.ts$/.test(e.name) && !/\.(spec|test)\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}

const rel = (p: string) => path.relative(REPO, p).replace(/\\/g, "/");

describe("db-migrations.yml path gate for invoices (hygiene C1a)", () => {
  it("controls: the path reader and the glob match the way GitHub's paths filter does", () => {
    const yml = [
      "on:",
      "  pull_request:",
      "    paths:",
      '      - "apps/api/prisma/**"',
      "      # a comment",
      '      - "apps/api/src/invoices/one.ts"',
      "  workflow_dispatch:",
    ].join("\n");
    expect(pullRequestPaths(yml)).toEqual(["apps/api/prisma/**", "apps/api/src/invoices/one.ts"]);
    expect(pathGlob("apps/api/src/invoices/**").test("apps/api/src/invoices/a/b.ts")).toBe(true);
    expect(pathGlob("apps/api/src/*.ts").test("apps/api/src/a/b.ts")).toBe(false);
    expect(pathGlob("apps/api/src/invoices/one.ts").test("apps/api/src/invoices/one2.ts")).toBe(
      false,
    );
  });

  it("controls: every way a file opens or joins a transaction is a tx marker", () => {
    for (const src of [
      "withAfterCommit(this.prisma, async (tx, after) => {});",
      "voidPaymentInTx(tx, after, id);",
      "this.prisma.tenantTransaction(async (tx) => {});",
      "deps.prisma.$transaction(async (tx) => {});",
    ])
      expect(TX_MARKER.test(src)).toBe(true);
    expect(TX_MARKER.test("this.prisma.forTenant().invoice.findMany({});")).toBe(false);
  });

  const globs = () => pullRequestPaths(fs.readFileSync(WORKFLOW, "utf8")).map(pathGlob);
  const onPath = (f: string, gs: RegExp[]) => gs.some((g) => g.test(f));
  const scanned = () =>
    GUARDED.flatMap((d) => sources(path.join(REPO, d)))
      .filter((f) => TX_MARKER.test(fs.readFileSync(f, "utf8")))
      .map(rel)
      .sort();

  it("every guarded folder has its own <folder>/** glob on db-migrations.yml paths", () => {
    const paths = pullRequestPaths(fs.readFileSync(WORKFLOW, "utf8"));
    expect(GUARDED.filter((d) => !paths.includes(`${d}/**`))).toEqual([]);
  });

  it("every pinned tx file is at its pinned path, opens or joins a transaction, and is on a db-migrations.yml path", () => {
    const gs = globs();
    const problems = TX_FILES.flatMap((f) => {
      const abs = path.join(REPO, f);
      if (!fs.existsSync(abs))
        return [`${f}: moved or deleted; pin its new path (it must be on a workflow path)`];
      if (!TX_MARKER.test(fs.readFileSync(abs, "utf8"))) return [`${f}: no tx marker; unpin it`];
      return onPath(f, gs) ? [] : [`${f}: off the db-migrations.yml paths`];
    });
    expect(problems).toEqual([]);
  });

  it("every invoices or payments source file with a tx marker is pinned and on a db-migrations.yml path", () => {
    const gs = globs();
    expect(gs.length).toBeGreaterThan(10);
    const txFiles = scanned();
    // Never vacuous: the service and the payment writers are among them today.
    expect(txFiles).toEqual(
      expect.arrayContaining([
        "apps/api/src/invoices/invoices.service.ts",
        "apps/api/src/invoices/payment-void-tx.ts",
        "apps/api/src/invoices/standalone-payment-writer.ts",
      ]),
    );
    expect(txFiles.filter((f) => !TX_FILES.includes(f))).toEqual([]);
    expect(txFiles.filter((f) => !onPath(f, gs))).toEqual([]);
  });
});
