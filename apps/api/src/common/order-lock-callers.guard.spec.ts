/**
 * SA-706c (c) — structural guard: every writer that can settle an order's credits, and every
 * invoice creation that can run on a CALLER's transaction, is classified with the first lock it
 * holds on the Order. The deadlock class (an FK insert takes KEY SHARE on the Order, settle's
 * lockOrderCreditSettle then upgrades it to FOR UPDATE) came back three times (SA-706, 706a, 706c)
 * because each new caller was reviewed by eye. This spec fails on any call site not listed here, so
 * a new caller has to declare — and a reviewer has to read — its first lock.
 *
 * Scans apps/api/src (non-spec, non-testing .ts, comments stripped). A site is `file#method`, the
 * nearest enclosing method/function. Add a row (and the proof that the lock really comes first) to
 * classify a new caller; never loosen the scan.
 */
import fs from "node:fs";
import path from "node:path";
import { ROW_LOCK_ORDER } from "./db-locks";
import { CREDIT_SITES } from "../orders/credit-sites";
import { findCalls, scanSource, type CallSite } from "../testing/source-scan";

const SRC = path.join(__dirname, "..");

const strip = (code: string) =>
  code
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/(^|[^:])\/\/.*$/gm, (m, lead: string) => lead + " ".repeat(m.length - lead.length));

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.isDirectory()) {
      return e.name === "node_modules" || e.name === "testing" ? [] : walk(path.join(dir, e.name));
    }
    return /\.ts$/.test(e.name) && !/\.(spec|test)\.ts$/.test(e.name)
      ? [path.join(dir, e.name)]
      : [];
  });
}

// A class member / top-level function head: `  async name(...) {`, `  name(` (multi-line params),
// `export async function name(`.
const HEAD =
  /^(?:(?:export )?(?:async )?function (\w+)\b[^\n]*|  (?:private |public |protected |static )*(?:async )?(\w+)\((?:[^\n]*\{[ \t]*|[ \t]*))$/gm;

/** `file#method` of every call of `name(` (definitions excluded). */
function callSites(name: string): string[] {
  const out: string[] = [];
  for (const file of walk(SRC)) {
    const src = strip(fs.readFileSync(file, "utf8"));
    const call = new RegExp(`\\b${name}\\(`, "g");
    let m: RegExpExecArray | null;
    while ((m = call.exec(src))) {
      if (/(async |function )$/.test(src.slice(Math.max(0, m.index - 8), m.index))) continue;
      let enclosing = "?";
      HEAD.lastIndex = 0;
      let h: RegExpExecArray | null;
      while ((h = HEAD.exec(src)) && h.index < m.index) enclosing = h[1] ?? h[2];
      out.push(`${path.relative(SRC, file).replace(/\\/g, "/")}#${enclosing}`);
    }
  }
  return [...new Set(out)].sort();
}

/**
 * Every call of `name(` (definitions excluded) with the text of its enclosing method up to the
 * call (`prefix`), so a guard can assert what that method locked BEFORE it.
 */
function callPrefixes(
  name: string,
): Array<{ site: string; prefix: string; args: string; line: number }> {
  const out: Array<{ site: string; prefix: string; args: string; line: number }> = [];
  for (const file of walk(SRC)) {
    const src = strip(fs.readFileSync(file, "utf8"));
    const call = new RegExp(`\\b${name}\\(`, "g");
    let m: RegExpExecArray | null;
    while ((m = call.exec(src))) {
      if (/(async |function )$/.test(src.slice(Math.max(0, m.index - 12), m.index))) continue;
      let start = 0;
      let enclosing = "?";
      HEAD.lastIndex = 0;
      let h: RegExpExecArray | null;
      while ((h = HEAD.exec(src)) && h.index < m.index) {
        start = h.index;
        enclosing = h[1] ?? h[2];
      }
      out.push({
        site: `${path.relative(SRC, file).replace(/\\/g, "/")}#${enclosing}`,
        prefix: src.slice(start, m.index),
        args: src.slice(m.index, src.indexOf(";", m.index)), // the whole call, multi-line or not
        line: src.slice(0, m.index).split("\n").length,
      });
    }
  }
  return out;
}

/** Every settleOrderCreditsInTx caller → the first lock it holds on the Order before it runs. */
const SETTLE_CALLERS: Record<string, string> = {
  "invoices/invoices.service.ts#createSplitInvoices":
    "own tx: lockOrderRow (SA-706); caller's tx: lockStopOrdersAndFit (completeWithPayment, SA-706c)",
  "invoices/invoices.service.ts#createPartialFromOrder": "lockOrderRow, first statement (SA-706)",
  // SA-860: the settle call moved out of markSent into the ONE shared helper. It takes no lock itself: BOTH callers (markSent's
  // tx and the issuing dry run, readSendSnapshot) take lockInvoiceRow (Order then Invoice, SA-404) and then lockCreditsForSend first.
  "invoices/invoice-send-snapshot.ts#runSendCredits":
    "caller holds lockInvoiceRow (Order then Invoice, SA-404) then lockCreditsForSend: markSent and the issuing dry run (SA-860)",
  // B1659 PR-C1: Update from order settles in its own apply tx, after withOrderBillingLock (Order, then the invoices).
  "invoices/invoices.service.ts#fromOrderDeps":
    "caller holds withOrderBillingLock (Order then Invoice, SA-760 R-1): UpdateFromOrderService.inLock or the order edit's tx",
  // W-2591: the settle the edit ran only after its commit now also runs inside it, before the cut's excess is judged.
  "invoices/restated-money.ts#settleRestatedMoneyInTx":
    "caller holds withOrderBillingLock (Order then Invoice, SA-760 R-1): the order edit's restate, after its rebuild",
  "orders/orders.service.ts#syncAndSettleOrderCredits":
    "lockOrderRow, first statement (SA-706a); create() and reconcileOrderAfterEdit both go through it",
  "orders/orders.service.ts#changeStatus":
    "settle is the tx's first statement: its own lockOrderCreditSettle takes the Order first",
  "returns/inline-returns.service.ts#issueCreditInTx":
    "caller holds the Order: captureInTx's first statement; issueCredit() lockOrderRow after the Return (SA-706c); approve() takes the customer lock, the Return, then lockOrderRows over the carrying and source orders (SA-1060 A-3)",
};

/**
 * Every createInvoiceFromOrder / createSplitInvoices call. `own-tx` = the callee opens its tx and
 * takes lockOrderRow first; `caller-tx` = it runs on the caller's tx, so the caller must already
 * hold the Order FOR UPDATE.
 */
const INVOICE_CREATE_CALLERS: Record<string, string> = {
  "invoices/invoices.controller.ts#createFromOrder": "own-tx: office from-order route",
  "invoices/invoices.service.ts#createInvoiceFromOrder": "own-tx or the caller's: see below",
  "invoices/invoices.service.ts#createInvoiceFromOrderWithTenant": "own-tx: fire-and-forget path",
  "orders/invoice-first-sale.ts#finalizeInvoiceFirstSale":
    "own-tx: no tx argument (createInvoiceFromOrder(id)), under the invoice-first-sale session lock",
  "orders/orders.service.ts#createSale":
    "own-tx: no tx argument (createInvoiceFromOrder(id, undefined, ...))",
  "invoices/delivered-reconcile.ts#reconcileDeliveredOrdersInTx":
    "caller-tx: completeWithPayment's lockStopOrdersAndFit holds every stop order FOR UPDATE first",
};

describe("order-lock callers: every settle / invoice-create caller declares its first lock (SA-706c)", () => {
  it("every settleOrderCreditsInTx call site is classified, and no classification is stale", () => {
    expect(callSites("settleOrderCreditsInTx")).toEqual(Object.keys(SETTLE_CALLERS).sort());
  });

  it("every createInvoiceFromOrder / createSplitInvoices call site is classified, and none is stale", () => {
    const found = [...callSites("createInvoiceFromOrder"), ...callSites("createSplitInvoices")];
    expect([...new Set(found)].sort()).toEqual(Object.keys(INVOICE_CREATE_CALLERS).sort());
  });

  it("the caller-tx invoice creation really is preceded by the stop-order lock (completeWithPayment)", () => {
    const routes = strip(fs.readFileSync(path.join(SRC, "routes/routes.service.ts"), "utf8"));
    const lock = routes.indexOf("lockStopOrdersAndFit(");
    const claim = routes.indexOf("claimStopCompletion(tx, stopId", lock);
    const reconcile = routes.indexOf("reconcileDeliveredStopOrders(", lock);
    expect(lock).toBeGreaterThan(-1);
    expect(claim).toBeGreaterThan(lock); // before the first write
    expect(reconcile).toBeGreaterThan(claim);
    const helper = strip(
      fs.readFileSync(path.join(SRC, "routes/complete-payment-reconcile.ts"), "utf8"),
    );
    expect(helper.indexOf("lockOrderRows(")).toBeLessThan(
      helper.indexOf("assertDeliveriesFitStop("),
    );
  });

  it("issueCredit() takes the Order right after the Return, before restock / mint / insert", () => {
    const src = strip(fs.readFileSync(path.join(SRC, "returns/inline-returns.service.ts"), "utf8"));
    const start = src.indexOf("async issueCredit(");
    expect(start).toBeGreaterThan(-1);
    const body = src.slice(start, start + 6000);
    const returnLock = body.indexOf('FROM "Return"');
    const orderLock = body.indexOf("lockOrderRow(tx, tenantId, fresh.orderId)");
    const firstWrite = Math.min(
      ...["restockReturnItems(", "issueCreditInTx("]
        .map((n) => body.indexOf(n))
        .filter((i) => i > -1),
    );
    expect(returnLock).toBeGreaterThan(-1);
    expect(orderLock).toBeGreaterThan(returnLock);
    expect(orderLock).toBeLessThan(firstWrite);
  });

  it("SA-1060 A-3 (L5): approve() takes the customer lock first, then the Return, then ONE lockOrderRows over the carrying and every source order, before any write", () => {
    const src = strip(fs.readFileSync(path.join(SRC, "returns/inline-returns.service.ts"), "utf8"));
    const start = src.indexOf("async approve(");
    expect(start).toBeGreaterThan(-1);
    const next = src.indexOf("\n  async ", start + 10);
    const body = src.slice(start, next > -1 ? next : undefined);
    const txStart = body.indexOf("tenantTransaction(");
    const customerLock = body.indexOf("this.lockCustomerInTx(tx, pre.customerId)");
    const returnLock = body.indexOf('FROM "Return"');
    const orderLocks = body.indexOf("lockOrderRows(tx, tenantId, [");
    const firstWrite = Math.min(
      ...["restockReturnItems(", "reverseLedgerForReturn(", "issueCreditInTx("]
        .map((n) => body.indexOf(n))
        .filter((i) => i > -1),
    );
    expect(txStart).toBeGreaterThan(-1);
    expect(customerLock).toBeGreaterThan(txStart); // inside the tx
    expect(returnLock).toBeGreaterThan(customerLock); // the customer lock is the tx's first statement
    expect(body.slice(txStart, customerLock)).not.toMatch(/\$executeRaw|\.update\(|\.create\(/);
    expect(orderLocks).toBeGreaterThan(returnLock);
    expect(orderLocks).toBeLessThan(firstWrite);
    expect(body.slice(orderLocks, orderLocks + 220)).toContain("sourceOrderId");
    expect(body).not.toContain("lockOrderRow(");
  });

  it("SA-706d: every transaction that claims a stop locks the stop's Orders FIRST (Order -> RouteRunStop, one order on every path)", () => {
    const offenders: string[] = [];
    let claims = 0;
    for (const file of walk(SRC)) {
      const src = strip(fs.readFileSync(file, "utf8"));
      const call = /\bclaimStopCompletion\(/g;
      let m: RegExpExecArray | null;
      while ((m = call.exec(src))) {
        if (/(async |function )$/.test(src.slice(Math.max(0, m.index - 12), m.index))) continue;
        claims += 1;
        // the enclosing method/function starts at the last head before the call
        let start = 0;
        HEAD.lastIndex = 0;
        let h: RegExpExecArray | null;
        while ((h = HEAD.exec(src)) && h.index < m.index) start = h.index;
        if (!src.slice(start, m.index).includes("lockStopOrdersAndFit("))
          offenders.push(
            `${path.relative(SRC, file).replace(/\\/g, "/")}:${src.slice(0, m.index).split("\n").length}`,
          );
      }
    }
    expect(claims).toBeGreaterThanOrEqual(2); // completeStop + completeWithPayment (the scan found them)
    expect(offenders).toEqual([]);
  });

  it("SA-706f: a run's terminal move locks the run's Orders BEFORE its stop rows (Orders -> RouteRunStop -> RouteRun)", () => {
    const sites = callPrefixes("lockRunStopsForTerminalStatus");
    expect(sites.map((s) => s.site).sort()).toEqual([
      "invoices/customer-move-run.ts#lockMoveRun",
      "routes/routes.service.ts#updateRunStatus",
      "routes/run-settlement.ts#settleRunInTx",
    ]);
    // W-3620: a customer change takes its order, and the others on its stop, before the run's stops.
    for (const s of sites.filter((x) => x.site.endsWith("#lockMoveRun")))
      expect(s.prefix).toMatch(/FROM "Order"[\s\S]*ORDER BY id FOR UPDATE/);
    for (const s of sites.filter((x) => x.site.endsWith("#updateRunStatus")))
      expect(s.prefix).toContain("lockRunOrdersForTerminalStatus(");
    // SA-1098 A-6: the settlement write takes the house order STOP rows -> RouteRun and no Orders (it writes none), so it
    // can never invert the Orders-first order above.
    for (const s of sites.filter((x) => x.site.endsWith("#settleRunInTx")))
      expect(s.prefix).not.toContain("lockRunOrdersForTerminalStatus(");
  });

  it("SA-706f: every other transaction that takes a RouteRunStop lock and writes Orders locks those Orders first", () => {
    // `lockRowsNoWait(tx, "RouteRunStop", ...)`: today only the at-stop change merge, which holds the
    // Order FOR UPDATE (raw or lockOrderRow(s)) before its NOWAIT stop lock.
    const sites = callPrefixes("lockRowsNoWait").filter((s) => s.args.includes('"RouteRunStop"'));
    expect(sites.map((s) => s.site)).toEqual([
      "orders/orders.service.ts#approveChangeRequestAtStop",
    ]);
    for (const s of sites)
      expect(s.prefix).toMatch(/FROM "Order" WHERE id = [^`]*FOR UPDATE|lockOrderRows?\(/);
  });

  it("SA-706f: completeStop and completeWithPayment re-run a conflict victim (coded 503 on exhaustion), each attempt starting clean", () => {
    const src = strip(fs.readFileSync(path.join(SRC, "routes/routes.service.ts"), "utf8"));
    for (const [label, reset] of [
      ["routes.completeStop", "autoCompleted = false;"],
      ["routes.completeWithPayment", "[autoCompleted, paymentIds, excess, advancePaymentId] ="],
    ] as const) {
      const at = src.indexOf(`retryRouteTx("${label}"`);
      expect(at).toBeGreaterThan(-1);
      // the attempt resets what the previous attempt may have set, before its first lock
      const body = src.slice(at, at + 600);
      expect(body).toContain(reset);
      expect(body.indexOf(reset)).toBeLessThan(body.indexOf("lockStopOrdersAndFit("));
    }
  });

  it("SA-706f: run-stop-reorder locks RouteRunStop rows and writes no Order rows (so it cannot invert the order)", () => {
    const file = strip(fs.readFileSync(path.join(SRC, "routes/run-stop-reorder.ts"), "utf8"));
    expect(file).toContain('FROM "RouteRunStop"'); // the pin is still about a stop locker
    expect(file).not.toMatch(
      /\.order\.(update|updateMany|create|createMany|delete|deleteMany|upsert)\b/,
    );
    expect(file).not.toMatch(/(UPDATE|DELETE FROM|INSERT INTO)\s+"Order"/i);
  });
});

/**
 * SA-760 R-1 — the billing-state writers. One lock order (Order -> the order's invoices id-sorted ->
 * re-read -> write), the advisory (`withOrderRecomputeLock`, family order-merge) always BEFORE rows.
 */
describe("order-lock callers: every order<->invoice billing-state writer takes the one lock order (SA-760 R-1)", () => {
  const read = (rel: string) => strip(fs.readFileSync(path.join(SRC, rel), "utf8"));
  /** The text of `name(`'s class member / function body (to the next member head at the same indent). */
  const bodyOf = (src: string, name: string): string => {
    const head = new RegExp(`^  (?:private |public )?(?:async )?${name}\\(`, "m").exec(src);
    expect(head).not.toBeNull();
    const start = head!.index;
    const end = src.indexOf("\n  }\n", start);
    return src.slice(start, end);
  };
  const IS = "invoices/invoices.service.ts";

  it("the helper takes the Order row, then the order's invoices id-sorted in one FOR UPDATE statement", () => {
    const src = read("invoices/order-billing-lock.ts");
    const body = src.slice(src.indexOf("export async function withOrderBillingLock"));
    expect(body.indexOf("lockOrderRow(")).toBeGreaterThan(-1);
    expect(body.indexOf("lockOrderRow(")).toBeLessThan(body.indexOf('FROM "Invoice"'));
    expect(body).toMatch(/FROM "Invoice"[^`]*ORDER BY id FOR UPDATE/);
    // never the unlocked client: the own-tx path is a tenantTransaction
    expect(src).not.toContain("forTenant()");
    expect(src).toContain("tenantTransaction(");
  });

  it("each public writer goes through the helper (no unlocked forTenant() fallback)", () => {
    const src = read(IS);
    expect(bodyOf(src, "reconcileOrderDraftInvoice")).toContain("inOrderBillingTxAfter(");
    expect(bodyOf(src, "reconcileOrderDeliveredInvoices")).toContain("inOrderBillingTx(");
    expect(bodyOf(src, "resyncOrderInvoicesForEdit")).toContain("inOrderBillingTx(");
    const mirror = bodyOf(src, "rebuildIssuedDepositMirrorOnDelivery");
    expect(mirror).toContain("withOrderBillingLock(");
    expect(mirror.indexOf("withOrderBillingLock(")).toBeLessThan(mirror.indexOf("db.invoice."));
    // B1659 PR-C1: the standalone Update from order apply takes the lock on both paths (own tx and a caller's tx)
    expect(bodyOf(read("invoices/update-from-order.ts"), "apply")).toContain("inOrderBillingTx(");
    // the bodies run on the tx they are handed
    for (const locked of [
      "reconcileOrderDraftInvoiceLocked",
      "reconcileOrderDeliveredInvoicesLocked",
    ])
      expect(bodyOf(src, locked)).not.toContain("forTenant()");
    expect(bodyOf(src, "reconcileOrderDraftInvoiceLocked")).toContain("const db = opts.tx;");
  });

  it("rebuildSiblingDrafts (the shared core) is reached only from locked writers", () => {
    expect(callSites("rebuildSiblingDrafts")).toEqual(
      [
        `${IS}#reconcileOrderDeliveredInvoicesLocked`,
        `${IS}#splitDeps`,
        `${IS}#projectEditedInvoiceTotals`, // planOnly: the overpay judge's read-only projection
        "invoices/order-draft-plan.ts#planOrderDraft", // W-2635: planOnly too, reached only from the projection above
        "invoices/split-draft-reconcile.ts#followingPlan", // planOnly: W-2667, may the hand-split drafts follow? writes nothing
        // the deps-injected extraction (split-draft-reconcile.ts): its interface member and its one call
        "invoices/split-draft-reconcile.ts#rebuildSiblingDrafts",
        "invoices/split-draft-reconcile.ts#reconcileSplitOrderDrafts",
        `${IS}#rebuildIssuedDepositMirrorOnDelivery`,
        `${IS}#resyncOrderInvoicesForEdit`,
      ].sort(),
    );
    expect(callPrefixes("reconcileSplitOrderDrafts").map((c) => c.site)).toEqual([
      `${IS}#reconcileOrderDraftInvoiceLocked`,
      "invoices/pickup-due.ts#pickupDueOf", // planOnly: W-2667, what the hand-over will ask for; writes nothing
    ]);
    expect(callSites("reconcileOrderDraftInvoiceLocked")).toEqual([
      `${IS}#reconcileOrderDraftInvoice`,
    ]);
    expect(callSites("reconcileOrderDeliveredInvoicesLocked")).toEqual([
      `${IS}#reconcileOrderDeliveredInvoices`,
    ]);
  });

  it("the void / unvoid / delete paths lock Order -> Invoice before they write invoicedQty", () => {
    const src = read(IS);
    // F2 (lens-1556 D3, GO recorded there): the +1 re-claim stays the planned adjust (unvoid only); the void and the
    // delete RE-DERIVE the counters from the invoices that are left (invoiced-qty-derive.ts), and an ambiguous group
    // re-uses the adjust PLAN for its release, so the plan has exactly those two callers. W-1504 PR-2: the void core
    // reaches the re-derive through voidDeps (bound there, never called), which feeds only voidInvoiceInTx.
    expect(callSites("adjustInvoicedQtyForInvoice")).toEqual([`${IS}#unvoidInvoice`]);
    expect(callSites("planInvoicedQtyAdjustment")).toEqual(
      [
        `${IS}#adjustInvoicedQtyForInvoice`,
        "invoices/invoiced-qty-derive.ts#setInvoicedQty",
        "invoices/unvoid-billing-claim.ts#planInvoicedQtyAdjustment", // its own definition line is read as a call,
      ].sort(),
    );
    expect(callSites("rederiveInvoicedQty")).toEqual(
      [
        `${IS}#deleteInvoice`,
        "invoices/invoice-void-tx.ts#voidInvoiceCoreInTx",
        "invoices/invoiced-qty-derive.ts#rederiveInvoicedQty", // its own definition line is read as a call
      ].sort(),
    );
    expect(bodyOf(src, "voidDeps")).toMatch(/\n\s+rederiveInvoicedQty,/);
    const unvoid = bodyOf(src, "unvoidInvoice");
    expect(unvoid.indexOf("lockInvoiceRow(")).toBeGreaterThan(-1);
    expect(unvoid.indexOf("lockInvoiceRow(")).toBeLessThan(
      unvoid.indexOf("adjustInvoicedQtyForInvoice("),
    );
    const del = bodyOf(src, "deleteInvoice");
    expect(del.indexOf('FROM "Order"')).toBeLessThan(del.indexOf('FROM "Invoice"'));
    expect(del.indexOf('FROM "Invoice"')).toBeLessThan(del.indexOf("rederiveInvoicedQty(tx"));
    // the derivation leaves the invoice out BY ID (VOID or about to go), and an ambiguous group reads its lines: the delete
    // calls it BEFORE the lines and the row go, the void AFTER its VOID claim
    expect(del.indexOf("rederiveInvoicedQty(tx")).toBeLessThan(
      del.indexOf("tx.invoiceItem.deleteMany"),
    );
    expect(del.indexOf("rederiveInvoicedQty(tx")).toBeLessThan(del.indexOf("tx.invoice.delete("));
    const voidTxSrc = read("invoices/invoice-void-tx.ts");
    const core = voidTxSrc.slice(voidTxSrc.indexOf("async function voidInvoiceCoreInTx("));
    expect(voidTxSrc).toContain("async function voidInvoiceCoreInTx(");
    expect(core.indexOf("status: InvoiceStatus.VOID")).toBeLessThan(
      core.indexOf("deps.rederiveInvoicedQty("),
    );
    // voidInvoiceInTx runs on its caller's tx: voidInvoice locks (Order ->) Invoice first; order-cancel-tx holds the Order
    expect(callSites("voidInvoiceInTx")).toEqual(
      [
        `${IS}#voidInvoice`,
        "orders/correction-void-draft.ts#voidDraftInTx", // W-1726 PR1b: lockInvoiceRow (Order, Invoice) before the void
        "orders/order-cancel-tx.ts#cancelOrderInTx",
      ].sort(),
    );
    const voidFn = bodyOf(src, "voidInvoice");
    expect(voidFn.indexOf("lockInvoiceRow(")).toBeLessThan(voidFn.indexOf("voidInvoiceInTx("));
  });

  // pc-7 R-1465 (W-1504 PR-3a): the guard above stops at voidDeps, so its callers are pinned by name. A new caller would
  // reach the void core without passing through the listed, locked callers. OP-7: shrink-only.
  const VOID_DEPS = /\.(voidDeps)\(/;
  const voidDepsCallers = (sites: CallSite[]) => sites.map((s) => `${s.file}#${s.fn}`).sort();
  it("voidDeps() is called by exactly releaseWalletPaymentsInTx and voidInvoiceInTx", () => {
    expect(voidDepsCallers(scanSource(VOID_DEPS))).toEqual([
      `${IS}#releaseWalletPaymentsInTx`,
      `${IS}#voidInvoiceInTx`,
    ]);
    const planted =
      "class S {\n  async sneak(tx: any) {\n    return core(this.voidDeps(), tx);\n  }\n}";
    expect(voidDepsCallers(findCalls(IS, planted, VOID_DEPS))).toEqual([`${IS}#sneak`]); // red probe
  });

  // B1659 C1b / SR-4 (2): the ONE in-tx caller of the builder inside the order edit's tx, classified by name and
  // count-pinned. The reason is the SR-4 ruling; a second caller, or an advisory lock in the edit tx, fails here.
  const EDIT_TX_BUILDER_CALLERS: Record<string, string> = {
    "orders/edit-overpay-judge.ts#judgeEditTail":
      "SR-4: under the edit's held Order row; the advisory is skipped by design; a concurrent back-sync waits on the row",
  };
  it("SR-4: the order edit's combined write runs after withOrderBillingLock, with no advisory lock in the edit tx", () => {
    const callers = scanSource(/\.inEdit\(/).map((s) => `${s.file}#${s.fn}`);
    expect(callers.sort()).toEqual(Object.keys(EDIT_TX_BUILDER_CALLERS)); // count-pinned, by name
    const src = read("orders/edit-overpay-judge.ts");
    const from = src.indexOf("export async function judgeEditTail(");
    const body = src.slice(from, src.indexOf("\n}\n", from)); // a top-level function, not a class member
    expect(body.indexOf("withOrderBillingLock(")).toBeGreaterThan(-1);
    expect(body.indexOf("withOrderBillingLock(")).toBeLessThan(body.indexOf(".inEdit("));
    for (const f of [body, bodyOf(read("invoices/update-from-order.ts"), "inEdit")]) {
      expect(f).not.toContain("withOrderRecomputeLock(");
      expect(f).not.toContain("withAdvisoryLock(");
      expect(f).not.toContain("recomputeOrderFromInvoices(");
    }
    // no partial retry inside the edit tx: the builder opens no transaction and has no retry of its own
    const inEdit = bodyOf(read("invoices/update-from-order.ts"), "inEdit");
    expect(inEdit).not.toMatch(/tenantTransaction\(|retry\w*\(/);
  });

  // B1659 C1b (R-1536 note): the refusal's plan read runs on the edit's own tx under the held Order row; one caller, by name.
  it("SR-4: refusalPlan has exactly one caller (refusalWithPlan) and opens no transaction or lock", () => {
    const callers = scanSource(/\.refusalPlan\(/).map((s) => `${s.file}#${s.fn}`);
    expect(callers.sort()).toEqual(["orders/edit-overpay-judge.ts#refusalWithPlan"]);
    const plan = bodyOf(read("invoices/update-from-order.ts"), "refusalPlan");
    expect(plan).not.toMatch(
      /tenantTransaction\(|retry\w*\(|withAdvisoryLock\(|withOrderRecomputeLock\(/,
    );
  });

  it("advisory before rows: no billing writer takes the order-merge advisory after the Order row, and recompute callers run after their own commit", () => {
    const src = read(IS);
    // the writers never call the advisory-wrapped recompute (it would take the advisory AFTER the Order row)
    for (const w of [
      "reconcileOrderDraftInvoiceLocked",
      "reconcileOrderDeliveredInvoicesLocked",
      "rebuildIssuedDepositMirrorOnDelivery",
      "rebuildSiblingDrafts",
      "resyncOrderInvoicesForEdit",
      "unvoidInvoice",
    ]) {
      expect(bodyOf(src, w)).not.toContain("recomputeOrderFromInvoices(");
      expect(bodyOf(src, w)).not.toContain("withOrderRecomputeLock(");
    }
    // recomputeOrderFromInvoices is called with NO tx (so it opens the advisory first, then its tx)
    // SR-4 (B1659 PR-C1, count-pinned, the one exception): Update from order's back-sync runs under the caller's held
    // Order row; the advisory is skipped by design; a concurrent back-sync waits on the row.
    const inTx = callPrefixes("recomputeOrderFromInvoices").filter(
      (c) => c.site === `${IS}#fromOrderDeps`,
    );
    // Exact count: the one in-tx site is fromOrderDeps. The standalone apply AND C1b's combined write reach it through
    // the same builder (no second call site); the edit-tx caller is pinned by name in the next test.
    expect(inTx).toHaveLength(1);
    // W-3424 (the second exception, by name): an invoice's items save runs its back-sync in the bill's transaction, which
    // already holds the Order row (`loadLockedInvoiceForEdit`, its first lock); the advisory after that row could deadlock.
    const inSave = callPrefixes("recomputeOrderFromInvoices").filter((c) =>
      c.args.includes("(inv.orderId, tx, "),
    );
    // W-3195 (the third, by name): Adjust prices takes `withOrderBillingLock` first, then writes the invoice and its order in
    // one save: an order saved between the two put its old price back on the draft.
    expect(inSave.map((c) => c.site)).toEqual([`${IS}#update`, `${IS}#applyPriceAdjustment`]);
    const adjust = bodyOf(src, "applyPriceAdjustment");
    expect(adjust.indexOf("withOrderBillingLock(")).toBeGreaterThan(-1);
    expect(adjust.indexOf("withOrderBillingLock(")).toBeLessThan(
      adjust.indexOf("lockInvoiceForPriceAdjustment("),
    );
    const save = read("invoices/save-with-order.ts");
    expect(save).not.toMatch(/withAdvisoryLock\(|withOrderRecomputeLock\(/);
    expect(save.indexOf("await saveBill(tx)")).toBeGreaterThan(-1);
    expect(save.indexOf("await saveBill(tx)")).toBeLessThan(save.indexOf("await syncOrder(tx)"));
    const calls = callPrefixes("recomputeOrderFromInvoices").filter(
      (c) =>
        c.site !== `${IS}#recomputeOrderFromInvoices` && // the delegate
        c.site !== "invoices/order-backsync.ts#recomputeOrderFromInvoices" && // R-1711 PR-1: its own advisory re-entry
        c.site !== `${IS}#fromOrderDeps` &&
        !inSave.some((s) => s.site === c.site && s.line === c.line),
    );
    expect(calls.length).toBeGreaterThan(0);
    // B1530 R-612: an explicit `undefined` tx with the acting user's id third still passes no tx
    for (const c of calls)
      expect(c.args).toMatch(
        /recomputeOrderFromInvoices\([^,()]*(\([^)]*\))?[^,()]*(, undefined, [\w?.]+)?\)$/,
      );
    // and the advisory wraps the transaction, not the other way round
    const fo = read("invoices/finalize-order-recompute.ts");
    const fn = fo.slice(fo.indexOf("export async function withOrderRecomputeLock"));
    expect(fn.indexOf("withAdvisoryLock(")).toBeLessThan(fn.indexOf("tenantTransaction("));
  });

  it("SA-1532 (R-246 M2): the DRAFT-return file writes the Invoice only on its transaction client `tx`, lock first", () => {
    const f = read("invoices/invoice-draft-return.ts");
    const WRITE = "(?:update|updateMany|upsert|delete|deleteMany)\\(";
    expect(f.match(new RegExp(`\\.invoice\\.${WRITE}`, "g"))).toHaveLength(2);
    expect(f.match(new RegExp(`\\btx\\.invoice\\.${WRITE}`, "g"))).toHaveLength(2);
    expect(f.match(/\.invoice\b(?!\.)/g)).toBeNull(); // the model is never aliased off the client
    expect(f.match(/\btenantTransaction\(\s*async \(\w+/g)?.map((c) => c.split("(").pop())).toEqual(
      ["tx", "tx"],
    );
    expect(f.match(/\blockInvoiceRow\(\s*\w+\s*,/g)).toEqual(["lockInvoiceRow(tx,"]);
    const revert = f.slice(f.indexOf("export async function revertInvoiceToDraftFlow("));
    expect(revert.indexOf("lockInvoiceRow(tx,")).toBeGreaterThan(-1);
    expect(revert.indexOf("lockInvoiceRow(tx,")).toBeLessThan(revert.indexOf("tx.invoice.update("));
    expect(f.match(/\bmarkRevertedToDraft\(\s*\w+\s*,/g) ?? []).toEqual([]); // commit 8: two "markRevertedToDraft(tx,"
    // R-246 LOW-5: no line writes here, so the file stays outside FREE_WRITER_FILES; a line write fails this first
    expect(
      f.match(
        /\.(?:invoiceItem|orderItem)\.(?:create|createMany|update|updateMany|upsert|delete|deleteMany)\(/g,
      ),
    ).toBeNull();
  });
});

/**
 * SA-893 (row 631 PR-1) — THE ONE ROW-LOCK ORDER: Return -> Order -> Invoice -> CreditNote (`ROW_LOCK_ORDER`, read from
 * db-locks.ts, never copied). Every method that touches two of these tables is classified with the order in which it
 * FIRST locks each one, and that order must follow the constant. A lock is an explicit `FOR UPDATE` / `FOR NO KEY
 * UPDATE`, a lock helper (expanded to the tables it locks), `lockRowsNoWait(tx, "<Table>")`, or the IMPLICIT row lock
 * of `tx.<table>.update / updateMany / delete / deleteMany / upsert` on existing rows (an insert locks no other row and
 * is exempt). The customer merge took its Orders by `updateMany` before its Returns: a `lockOrderRow`-only scan misses
 * exactly that. A new or changed site fails until it is classified; a CALLER's locks are not seen, so a method that
 * runs on a caller's held locks is an EXCEPTION with its reason.
 */
describe("SA-893: every transaction takes Return -> Order -> Invoice -> CreditNote in that order", () => {
  type Table = (typeof ROW_LOCK_ORDER)[number];
  /**
   * A function whose locks a CALLER inherits: a lock helper (`lock*`, `with*Lock*`), a `release*InTx` row-lock step, or
   * `deleteOrderInvoice` (its `invoice.delete` row-locks the Invoice; without it `deleteOrder` and the customer merge
   * drop below two tables and stop being classified at all), or `teardownOrderInvoicesInTx` (W-1503 K0: `deleteOrder`'s
   * invoice teardown, moved verbatim; it holds the Invoice locks `deleteOrder` took inline).
   */
  const HELPER_NAME =
    /^(?:lock[A-Z]\w*|with\w*Lock\w*|release\w*InTx|deleteOrderInvoice|teardownOrderInvoicesInTx)$/;
  const MODEL: Record<string, Table> = {
    return: "Return",
    order: "Order",
    invoice: "Invoice",
    creditNote: "CreditNote",
  };
  const EVENT =
    /FROM "(Return|Order|Invoice|CreditNote)"[^`]*FOR (?:NO KEY )?UPDATE|\blockRowsNoWait\(\s*\w+,\s*"(Return|Order|Invoice|CreditNote)"|\btx\.(return|order|invoice|creditNote)\.(?:update|updateMany|delete|deleteMany|upsert)\(|\b(\w+)\(/g;
  type Step = { table: Table } | { call: string };

  /** Every function body's lock steps in text order: a direct row lock, or a call of a helper. */
  function scanBodies(): Array<{ site: string; name: string; steps: Step[] }> {
    const bodies: Array<{ site: string; name: string; steps: Step[] }> = [];
    for (const file of walk(SRC)) {
      const src = strip(fs.readFileSync(file, "utf8"));
      const rel = path.relative(SRC, file).split(path.sep).join("/");
      const heads: Array<{ at: number; name: string }> = [];
      HEAD.lastIndex = 0;
      let h: RegExpExecArray | null;
      while ((h = HEAD.exec(src))) heads.push({ at: h.index, name: h[1] ?? h[2] });
      const byName = new Map<string, Step[]>();
      EVENT.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = EVENT.exec(src))) {
        let step: Step | undefined;
        if (m[1] ?? m[2]) step = { table: (m[1] ?? m[2]) as Table };
        else if (m[3]) step = { table: MODEL[m[3]] };
        else if (m[4] && HELPER_NAME.test(m[4])) {
          // a helper's own definition is not a call
          if (/(function |async )$/.test(src.slice(Math.max(0, m.index - 9), m.index))) continue;
          step = { call: m[4] };
        }
        if (!step) continue;
        let name = "?";
        for (const hh of heads) if (hh.at < m.index) name = hh.name;
        if (!byName.has(name)) byName.set(name, []);
        byName.get(name)!.push(step);
      }
      for (const [name, steps] of byName) bodies.push({ site: `${rel}#${name}`, name, steps });
    }
    return bodies;
  }

  /** Each function's first-lock order, its helpers expanded to a fixed point (a helper's tables come from its own body). */
  function lockSequences(): { sites: Record<string, string>; helperClash: string[] } {
    const bodies = scanBodies();
    const helperSteps = new Map<string, Step[]>();
    const helperClash: string[] = [];
    for (const b of bodies) {
      if (!HELPER_NAME.test(b.name)) continue;
      const prev = helperSteps.get(b.name);
      if (prev && JSON.stringify(prev) !== JSON.stringify(b.steps)) helperClash.push(b.name);
      if (!prev) helperSteps.set(b.name, b.steps);
    }
    const resolved = new Map<string, Table[]>();
    const expand = (steps: Step[], seen: Set<string>): Table[] =>
      steps.flatMap((s) => {
        if ("table" in s) return [s.table];
        if (seen.has(s.call) || !helperSteps.has(s.call)) return [];
        if (!resolved.has(s.call))
          resolved.set(s.call, expand(helperSteps.get(s.call)!, new Set([...seen, s.call])));
        return resolved.get(s.call)!;
      });
    const sites: Record<string, string> = {};
    for (const b of bodies) {
      const firsts = [...new Set(expand(b.steps, new Set([b.name])))];
      if (firsts.length >= 2) sites[b.site] = firsts.join(" > ");
    }
    return { sites, helperClash: [...new Set(helperClash)].sort() };
  }
  const follows = (seq: string) => {
    const ranks = seq.split(" > ").map((t) => ROW_LOCK_ORDER.indexOf(t as Table));
    return ranks.every((r, i) => i === 0 || r > ranks[i - 1]);
  };

  /** Every method that touches two of the tables, with its first-lock order. */
  const ROW_LOCK_SITES: Record<string, string> = {
    "bookkeeping/bookkeeping.service.ts#writeLedgerPayment": "Order > Invoice",
    "common/db-locks.ts#lockRowsNoWait": "Order > Invoice",
    "credit-notes/credit-note-locks.ts#lockCreditsForSend": "CreditNote > Invoice",
    "credit-notes/credit-note-locks.ts#lockCustomerCreditsForSweep": "Order > Invoice > CreditNote",
    "credit-notes/credit-note-locks.ts#lockInvoiceForCredit": "Order > Invoice",
    "credit-notes/credit-note-locks.ts#lockMemoSpread": "Order > Invoice > CreditNote",
    "credit-notes/credit-note-locks.ts#lockOrderCreditSettle": "Order > Invoice > CreditNote",
    "credit-notes/credit-notes.service.ts#applyCreditInTx": "Invoice > CreditNote",
    "credit-notes/credit-notes.service.ts#applyToInvoice": "Order > Invoice > CreditNote",
    "credit-notes/credit-notes.service.ts#autoApplyMemoAcrossInvoices":
      "Order > Invoice > CreditNote",
    "credit-notes/credit-notes.service.ts#autoApplyOldestCreditsInTx":
      "Order > Invoice > CreditNote",
    "credit-notes/credit-notes.service.ts#create": "Return > Order > Invoice", // SA-893: the linked Return locked before the Invoice
    "credit-notes/credit-notes.service.ts#restoreCreditFromPaymentInTx":
      "Order > Invoice > CreditNote",
    "credit-notes/credit-notes.service.ts#settleOrderCreditsInTx": "Order > Invoice > CreditNote",
    "credit-notes/credit-notes.service.ts#unapplyFromInvoice": "Order > Invoice",
    "credit-notes/credit-notes.service.ts#voidWithReversalInTx": "Order > Invoice > CreditNote",
    "credit-notes/line-credit-headroom.ts#lockOrderPoolRows": "Order > Invoice",
    "customers/customer-delete-stock.ts#releaseLiveOrderStockInTx": "Return > Order",
    "customers/customers.service.ts#deleteAllCustomers": "Return > Order > Invoice",
    "customers/customers.service.ts#deleteCustomer": "Return > Order",
    "customers/customers.service.ts#mergeCustomers": "Return > Order > Invoice > CreditNote", // SA-893: both customers' Returns locked FIRST
    "customers/customers.service.ts#runImportedCustomersCleanup": "Return > Order > Invoice",
    "import/import.service.ts#importInvoices": "Order > Invoice",
    "invoices/invoice-send-guard.ts#lockInvoiceRow": "Order > Invoice",
    "invoices/invoice-send-guard.ts#lockInvoicesForPayment": "Order > Invoice",
    "invoices/invoice-send-snapshot.ts#readSendSnapshot": "Order > Invoice > CreditNote",
    "invoices/invoice-terms-edit.ts#updateInvoiceTerms": "Order > Invoice", // W-1487: lockInvoiceRow first
    "invoices/invoice-write-off.ts#ensureWriteOffEvent": "Order > Invoice",
    "invoices/invoice-write-off.ts#reinstateInTx": "Order > Invoice",
    "invoices/invoice-write-off.ts#writeOffInTx": "Order > Invoice",
    "invoices/invoices.service.ts#applyPriceAdjustment": "Order > Invoice", // W-3195: withOrderBillingLock first
    "invoices/invoices.service.ts#deleteInvoice": "Order > Invoice",
    "invoices/invoices.service.ts#markSent": "Order > Invoice > CreditNote",
    "invoices/invoices.service.ts#rebuildIssuedDepositMirrorOnDelivery": "Order > Invoice",
    "invoices/correction/restore-sale.ts#restoreSale": "Order > Invoice", // W-3626: first in the reopen it runs in
    "invoices/correction/sale-header-edit.ts#saveSaleHeader": "Order > Invoice", // W-2580: lockInvoiceRow first (the invoice row only)
    "invoices/correction/void-sale.ts#voidSale": "Return > Order > Invoice", // IF-1S.5: the cancel's own lock, taken first to judge under it; W-2658: the sale's inline Return rows before it
    "invoices/invoice-customer-move.ts#writeMove": "Order > Invoice", // W-1850 PR-1 / W-1854: lockInvoiceRow(tx, id, orderId) first (Order, then Invoice); an order-less invoice has no Order; the order-merge advisories and both customers' returns locks are taken before the tx body
    "invoices/invoice-draft-return.ts#revertInvoiceToDraftFlow": "Order > Invoice", // SA-1508: lockInvoiceRow first
    "invoices/invoice-order-match.ts#assertDoorReachesInvoices": "Order > Invoice", // B1659: withOrderBillingLock, then reads
    "invoices/invoice-order-match.ts#assertEditReachesInvoices": "Order > Invoice", // B1659: withOrderBillingLock, then reads
    "invoices/invoice-order-match.ts#assertInvoicesInStep": "Order > Invoice", // B1659: withOrderBillingLock when asked, then reads
    "invoices/invoices.service.ts#unvoidInvoice": "Order > Invoice",
    "invoices/invoices.service.ts#voidInvoice": "Order > Invoice",
    "invoices/invoice-void-tx.ts#voidInvoiceCoreInTx": "Invoice > CreditNote", // W-1504 PR-2: moved from invoices.service.ts
    "invoices/restated-money.ts#settleRestatedMoneyInTx": "Order > Invoice > CreditNote", // W-2591: the settle's own locks, on rows the edit holds, before own credit (AdvancePayment) is drawn
    "invoices/standalone-payment-writer.ts#writeStandalonePayment": "Order > Invoice",
    "invoices/locked-invoice-edit.ts#loadLockedInvoiceForEdit": "Order > Invoice",
    "invoices/order-billing-lock.ts#inOrderBillingTx": "Order > Invoice",
    "invoices/order-billing-lock.ts#withOrderBillingLock": "Order > Invoice",
    "orders/correction-void-draft.ts#voidDraftInTx": "Order > Invoice > CreditNote", // W-1726 PR1b: lockInvoiceRow, then lockSourcedCreditNotes, before the void
    "orders/counter-sale/counter-sale-void.service.ts#voidInTx": "Order > Invoice",
    "orders/edit-overpay-judge.ts#assertEditCannotOverpay": "Order > Invoice",
    "orders/edit-overpay-judge.ts#judgeEditTail": "Order > Invoice", // B1659 C1b: withOrderBillingLock before the combined write
    "orders/edit-overpay-judge.ts#judgeOrKeepInvoices": "Order > Invoice", // W-2846: withOrderBillingLock before the relink
    "orders/note-alone.ts#saveNotesAlone": "Order > Invoice", // W-2783: lockEditedOrder first; writes notes only, no quantity
    "orders/edit-overpay-judge.ts#relinkFullList": "Order > Invoice", // W-2667: withOrderBillingLock first
    "orders/edit-overpay-judge.ts#judgeCreditFloor": "Order > Invoice", // B1595: the credit floor, withOrderBillingLock first (W-2667: the body of assertNoCutBelowCredit)
    "orders/order-cancel-impact.ts#lockOrderAndInvoicesInTx": "Order > Invoice",
    "orders/order-cancel-impact.ts#lockOrderForCancel": "Order > Invoice",
    "orders/order-cancel-tx.ts#cancelOrderInTx": "Order > Invoice",
    "orders/order-dates-edit.ts#changeOrderDates": "Order > Invoice", // W-3627: lockOrderRow first, then lockInvoiceRow(tx, id, null) by id
    "orders/order-merge-fold.ts#forceConsolidateCustomerImpl": "Order > Invoice", // SA-1162: moved out of orders.service.ts
    "orders/orders.service.ts#approveChangeRequestAtStop": "Order > Invoice",
    "orders/orders.service.ts#deleteOrder": "Order > Invoice",
    "orders/orders.service.ts#updateOrderItems": "Order > Invoice",
    "orders/replace-after-delivery.ts#lockEditedOrder": "Order > Invoice",
    "regulated/ledger-locks.ts#lockLedgerDocumentRows": "Order > Invoice",
    "regulated/parked-reversal-resolution.service.ts#resolve": "Return > Order",
    "returns/inline-returns.service.ts#approve": "Return > Order",
    "returns/inline-returns.service.ts#cancel": "Return > Order > Invoice > CreditNote",
    "returns/inline-returns.service.ts#issueCredit": "Return > Order",
    "returns/inline-returns.service.ts#refund": "Return > Order > Invoice",
    "returns/inline-returns.service.ts#storeCreditInstead": "Return > Order > Invoice",
    "returns/return-undo.ts#undo": "Return > Order > Invoice > CreditNote", // B1660: the inline cancel's sequence, the memo last
    "returns/returns.service.ts#cancel": "Return > Order > Invoice",
    "returns/returns.service.ts#claimRefund": "Return > Order > Invoice",
    "returns/returns.service.ts#receive": "Return > Order",
    "system-config/settings.controller.ts#clearFinancialData": "Invoice > CreditNote",
  };

  /** Sites whose observed order is NOT the house order, each running on locks its CALLER already holds. */
  const CALLER_HELD: Record<string, string> = {
    "credit-notes/credit-note-locks.ts#lockCreditsForSend":
      "SA-860: both callers (markSent, readSendSnapshot) take lockInvoiceRow (Order -> Invoice) BEFORE it; its Invoice lock re-takes a held row",
  };

  /** KNOWN inverses: NOT safe, each tied to the work item that removes it. Never add one without a W- item. */
  // W-757 removed the last entry: restoreCreditFromPaymentInTx now takes its payment's Order -> Invoice first.
  const KNOWN_INVERSE: Record<string, string> = {};

  it("the order is the one constant: Return -> Order -> Invoice -> CreditNote -> AdvancePayment -> VendorBill -> PurchaseOrder", () => {
    expect([...ROW_LOCK_ORDER]).toEqual([
      "Return",
      "Order",
      "Invoice",
      "CreditNote",
      "AdvancePayment", // SA-1552 PR1: a credit payout locks the one advance row (FOR UPDATE) after any note
      "VendorBill", // W-1483 P4a-2: a bill-backed charge locks the bill, then the PO
      "PurchaseOrder",
    ]);
  });

  it("every transaction that touches two of the tables is classified, and no classification is stale", () => {
    const { sites, helperClash } = lockSequences();
    expect(helperClash).toEqual([]); // one helper name, one lock sequence
    expect(sites).toEqual(ROW_LOCK_SITES);
  });

  it("every classified order follows ROW_LOCK_ORDER, or is a listed caller-held exception or known inverse", () => {
    const sites = lockSequences().sites;
    const off = Object.entries(sites)
      .filter(([site, seq]) => !follows(seq) && !(site in CALLER_HELD) && !(site in KNOWN_INVERSE))
      .map(([site, seq]) => `${site}: ${seq}`);
    expect(off).toEqual([]);
    for (const site of [...Object.keys(CALLER_HELD), ...Object.keys(KNOWN_INVERSE)]) {
      expect(site in ROW_LOCK_SITES).toBe(true);
      expect(follows(sites[site])).toBe(false); // a stale exception (now in order) must be removed
    }
    for (const why of Object.values(KNOWN_INVERSE)) expect(why).toMatch(/^W-\d+/);
  });

  it("SA-898: restoreCreditFromPaymentInTx has exactly its 7 classified callers, each holding the Order first", () => {
    const CS = "credit-notes/credit-notes.service.ts";
    // W-757 verified all six: each holds the payment's Order before the restore takes its Invoice, then the note.
    const callers = [
      "cancelStandaloneInTx", // InlineReturnsService.cancel: one sorted pass incl. the payment targets (W-757)
      "giveAppliedBackInTx", // W-3415: an invoice with no order; its edit holds the invoice before the notes
      "pullBackOrderCreditPair", // syncOrderCreditSelections: the caller's lockOrderRow
      "releaseCreditsInTx", // order cancel (lockOrderAndInvoicesInTx), delete (lockDeleteLines), wallet release
      "settleOrderCreditsInTx", // lockOrderCreditSettle: the Order, its invoices, then the notes
      "unapplyFromInvoice", // lockInvoiceForCredit as its first statement (W-757)
      "voidWithReversalInTx", // sorted Orders, then Invoices, then the note
    ].map((m) => `${CS}#${m}`);
    expect(callSites("restoreCreditFromPaymentInTx")).toEqual(callers);
    const src = strip(fs.readFileSync(path.join(SRC, CS), "utf8"));
    expect(src.match(/\bthis\.restoreCreditFromPaymentInTx\(/g)).toHaveLength(7);
  });
});

describe("IF-1S PR 3: the invoice-to-sale translator takes no lock of its own", () => {
  it("the translator holds no transaction, no FOR UPDATE and no order lock", () => {
    // The order engine takes advisory -> Order -> Products -> invoices inside ONE transaction. A translator that opened
    // its own, or locked a row first, would hold a lock across that transaction (two-transaction deadlock, L-016).
    const files = [
      "invoices/correction/invoice-line-to-order-edit.ts",
      "invoices/correction/sale-invoice-links.ts",
      "invoices/correction/sibling-group.ts", // IF-1S PR 8: the group rule runs on both reads, locking nothing
    ];
    const banned = [
      /\$transaction\b/,
      /\btenantTransaction\b/,
      /\binOrderBillingTx\b/,
      /FOR\s+(NO\s+KEY\s+)?UPDATE|FOR\s+SHARE|NOWAIT|SKIP\s+LOCKED/i,
      /\bwithAdvisoryLock\b|\bpg_advisory/,
      /\block\w*Rows?\b/, // lockOrderRow, lockOrderRows, lockRowsNoWait, lockProductsForStock
      /\$queryRaw|\$executeRaw/,
    ];
    const hits = files.flatMap((rel) => {
      const src = strip(fs.readFileSync(path.join(SRC, rel), "utf8"));
      return banned.filter((re) => re.test(src)).map((re) => `${rel}: ${re}`);
    });
    expect(hits).toEqual([]);
    // It reaches the engine only through updateOrderItems (never threading a transaction into it).
    const src = strip(fs.readFileSync(path.join(SRC, files[0]), "utf8"));
    expect(src).toMatch(/\.updateOrderItems\(/);
    expect(src).not.toMatch(/\btx\b/);
  });
});

describe("B1659 B-15 (R4): provenance is written only under the order's locks, never by a read", () => {
  it("relinkExactPairs has exactly its classified callers, and no read path or loadResyncInputs calls it", () => {
    // resyncOrderInvoicesForEdit: inside `inOrderBillingTx` (Order row, then the invoices, SA-760 R-1).
    // recomputeOrderFromInvoices: the partial-coverage branch, under lockOrderRow (B-5: an exact pair only).
    // PR-A's assertEditReachesInvoices: after withOrderBillingLock, before the reach answer (checked below).
    // (the first entry of each list is the definition itself: callSites matches `name(`.)
    expect(callSites("relinkExactPairs")).toEqual([
      "invoices/invoice-line-relink.ts#relinkExactPairs",
      "invoices/invoice-order-match.ts#assertEditReachesInvoices",
      "invoices/invoices.service.ts#resyncOrderInvoicesForEdit",
      "invoices/order-backsync.ts#recomputeOrderFromInvoices", // R-1711 PR-1: moved out of invoices.service.ts
      "orders/edit-overpay-judge.ts#judgeOrKeepInvoices", // W-2846: before the held look, under the billing lock
      "orders/edit-overpay-judge.ts#relinkFullList", // W-2667: in the edit tx, after withOrderBillingLock
    ]);
    expect(callSites("stampBacksyncLink")).toEqual([
      "invoices/invoice-line-relink.ts#stampBacksyncLink",
      "invoices/order-backsync.ts#recomputeOrderFromInvoices",
    ]);
    const resync = strip(fs.readFileSync(path.join(SRC, "invoices/resync-plan.ts"), "utf8"));
    expect(resync).not.toMatch(/relinkExactPairs|stampBacksyncLink|stampOrderItemLinks/);
    const policy = strip(
      fs.readFileSync(path.join(SRC, "invoices/invoice-edit-policy.ts"), "utf8"),
    );
    expect(policy).not.toMatch(/relinkExactPairs|stampBacksyncLink|stampOrderItemLinks/); // orderReachOf reads
  });

  it("assertEditReachesInvoices takes the locks, then relinks, then answers; no other function in invoice-order-match.ts relinks", () => {
    const src = strip(fs.readFileSync(path.join(SRC, "invoices/invoice-order-match.ts"), "utf8"));
    const body = src.slice(src.indexOf("export async function assertEditReachesInvoices("));
    const fn = body.slice(0, body.indexOf("\n}\n"));
    const lock = fn.indexOf("withOrderBillingLock(");
    const relink = fn.indexOf("relinkExactPairs(");
    const reach = fn.indexOf("orderInvoiceReach(");
    expect(lock).toBeGreaterThan(-1);
    expect(relink).toBeGreaterThan(lock);
    expect(reach).toBeGreaterThan(relink);
    expect(src.match(/relinkExactPairs\(/g)).toHaveLength(1); // the reads (orderInvoiceReach, the door) never relink
  });

  it("relinkFromNonLiveLines (the Update from order apply) has exactly its one classified caller", () => {
    // `write` runs only inside the apply's `run`, which is `inOrderBillingTx(...)` (Order row, then invoices).
    expect(
      callSites("relinkFromNonLiveLines").filter(
        (s) => !s.startsWith("invoices/invoice-line-relink"),
      ),
    ).toEqual(["invoices/update-from-order.ts#write"]);
  });
});

/**
 * W-1963 C3: the customer-credit lock. Every site that takes it is named with its form, and a holder of the session form never
 * takes the xact form of the same key (they conflict: the same transaction could never get it).
 */
describe("order-lock callers: the customer-credit lock (W-1963 C3)", () => {
  /** `lockCreditInTx` (the xact form): who takes it, and where in the transaction. */
  const XACT_CALLERS: Record<string, string> = {
    "orders/credit-sites.ts#judgeCreditUnderLock": "lock, then judge on the same tx (L-301)",
    "orders/orders.service.ts#updateOrderItems":
      "READ COMMITTED edit: inside dl.lockFirst, after the returns locks and before the void and the Order row",
    "orders/orders.service.ts#approveChangeRequestAtStop":
      "READ COMMITTED at-door change: before the Order row lock",
    "invoices/invoice-raise-lock.ts#lockRaiseCredit":
      "READ COMMITTED issued-invoice raise (edit, price change): the tx's first statement, before the Order and Invoice row locks (W-2009)",
  };
  /** `judgeCreditUnderLock`: reached only through the hold the gate hands a create. */
  const JUDGE_CALLERS: Record<string, string> = {
    "orders/credit-sites.ts#creditHoldOf":
      "CreditHold.inTx: create() runs it as the tx's lock after the returns lock",
  };
  /** `underCreditSession` (the session form): around a Serializable attempt loop. */
  const SESSION_CALLERS: Record<string, string> = {
    "orders/credit-sites.ts#creditHoldOf": "CreditHold.session: draft promotion",
    "invoices/invoice-credit-gate.ts#holdSend": "plain-invoice send (markSent)",
  };
  /** `underCreditAfterDelivery`: the session form after the email went (never refuses for credit). */
  const AFTER_CALLERS: Record<string, string> = {
    "invoices/invoice-credit-gate.ts#holdSend": "plain-invoice send after the email (markSent)",
  };
  /** Every take site of the credit site table and what the lock does for it. A new take site fails here until classified. */
  const TAKE_SITES: Record<string, string> = {
    "order.create": "xact, through the hold the gate hands create()",
    "standing.create":
      "xact, StandingCredit.inTx in the template create tx, after the replay check (W-1963 C4)",
    "order.reopen": "xact, reopenOrder's stock tx before claimReopenInTx (W-1963 C4)",
    "order.deliverAgain":
      "xact, deliverAgainInTx after the returns lock, before the Order row (W-1963 C4)",
    "stop.reopen":
      "xact, reopenStop's tx after the returns lock, before lockThenAssertNoLiveReturn's row locks (W-2191)",
    "order.promote": "session, through the hold the gate hands changeStatus()",
    "invoice.issue": "session, holdSendCredit around markSent (send and sendEmail)",
    "order.edit": "xact, updateOrderItems inside dl.lockFirst",
    "order.atDoorChange": "xact, approveChangeRequestAtStop before the Order row",
    "invoice.raise":
      "xact, lockRaiseCredit first in the edit tx (loadLockedInvoiceForEdit) and the price-change tx, before the Order and Invoice row locks (W-2009)",
  };

  it("every call site of each form is classified, and none is stale", () => {
    // a function's own declaration is not a caller
    const callers = (fn: string) => callSites(fn).filter((c) => !c.endsWith(`#${fn}`));
    expect(callers("lockCreditInTx")).toEqual(Object.keys(XACT_CALLERS).sort());
    expect(callers("judgeCreditUnderLock")).toEqual(Object.keys(JUDGE_CALLERS).sort());
    expect(callers("underCreditSession")).toEqual(Object.keys(SESSION_CALLERS).sort());
    expect(callers("underCreditAfterDelivery")).toEqual(Object.keys(AFTER_CALLERS).sort());
  });

  it("every take site of the credit site table is classified", () => {
    const takes = Object.entries(CREDIT_SITES)
      .filter(([, row]) => row.kind === "take")
      .map(([name]) => name)
      .sort();
    expect(takes).toEqual(Object.keys(TAKE_SITES).sort());
  });

  it("a holder of the session form never takes the xact form of the same key", () => {
    const gate = strip(fs.readFileSync(path.join(SRC, "invoices/invoice-credit-gate.ts"), "utf8"));
    expect(gate).not.toMatch(/lockCreditInTx\(|judgeCreditUnderLock\(|\.inTx\(/);
    // changeStatus (the promotion) and send (the invoice) hold the session form: neither takes the xact form
    for (const [rel, head] of [
      ["orders/orders.service.ts", "async changeStatus("],
      ["invoices/invoices.service.ts", "async send("],
    ]) {
      const src = strip(fs.readFileSync(path.join(SRC, rel), "utf8"));
      const start = src.indexOf(head);
      expect(start).toBeGreaterThan(-1);
      const rest = src.slice(start + head.length);
      const end = rest.search(/\n {2}(?:private |public )?async \w+\(/);
      expect(rest.slice(0, end)).not.toMatch(/lockCreditInTx\(|judgeCreditUnderLock\(|\.inTx\(/);
    }
    // the session form itself never takes the xact form
    const sites = strip(fs.readFileSync(path.join(SRC, "orders/credit-sites.ts"), "utf8"));
    for (const fn of ["underCreditSession", "underCreditAfterDelivery"]) {
      const from = sites.indexOf(
        `export ${fn === "underCreditSession" ? "async " : ""}function ${fn}`,
      );
      expect(from).toBeGreaterThan(-1);
      const body = sites.slice(from, sites.indexOf("\n}\n", from));
      expect(body).not.toMatch(/advisoryXactLock\(|lockCreditInTx\(|judgeCreditUnderLock\(/);
    }
  });

  it("deliverEmail judges before the email and never refuses after it", () => {
    const src = strip(fs.readFileSync(path.join(SRC, "invoices/invoices.service.ts"), "utf8"));
    const from = src.indexOf("private async deliverEmail(");
    // W-3664: the after-delivery half is `issueEmailed`, directly after it (a press that finishes an earlier email uses it too)
    const issue = src.indexOf("private async issueEmailed(", from);
    expect(issue).toBeGreaterThan(from);
    expect(src.slice(from, issue)).toMatch(/sendInvoice\([\s\S]*this\.issueEmailed\(/);
    const body = src.slice(from, src.indexOf("\n  }\n", issue));
    const gate = body.indexOf("credit.gateEmailSend(");
    const send = body.indexOf("emailService.sendInvoice(");
    const after = body.indexOf("credit.holdSendCredit(");
    expect(gate).toBeGreaterThan(-1);
    expect(send).toBeGreaterThan(gate); // the late judge sits before the transport ...
    expect(after).toBeGreaterThan(send); // ... and the hold around markSent only after it
    expect(body.slice(after, after + 400)).toMatch(/markSent\([^)]*true, \{[^)]*\)[\s\S]*true,/); // afterDelivery
  });

  /** Any Order, Stop, Invoice or Return-draft ROW lock: `customer-credit` is outermost of these in its transaction. */
  const ROW_LOCKS =
    /FOR UPDATE|FOR NO KEY UPDATE|lockRowsNoWait\(|lockEditedOrder\(|lockOrderRows\(|voidDraftInTx\(|withOrderBillingLock\(|lockInvoiceRow\(|lockCreditsForSend\(/;

  it("in each transaction that takes customer-credit, the credit lock comes before its first Order, Stop or Invoice row lock", () => {
    const svc = strip(fs.readFileSync(path.join(SRC, "orders/orders.service.ts"), "utf8"));
    const before = (src: string, from: string, to: string) => {
      const a = src.indexOf(from);
      const b = src.indexOf(to, a);
      expect(a).toBeGreaterThan(-1);
      expect(b).toBeGreaterThan(a); // the credit call sits inside that transaction ...
      return src.slice(a, b);
    };
    // create: the hold's inTx runs right after the returns lock, ahead of every row lock of the create tx
    expect(before(svc, '"orders.create",', "creditHold?.inTx(")).not.toMatch(ROW_LOCKS);
    // edit: nothing row-locking precedes lockFirst in the edit tx, and lockFirst runs the credit lock before its void and
    // before the Order row (lockEditedOrder), which follows it
    expect(before(svc, "inlineReturn.runEditTx(", "dl.lockFirst(")).not.toMatch(ROW_LOCKS);
    expect(svc.indexOf('lockCreditInTx(tx, "order.edit"')).toBeLessThan(
      svc.indexOf("lockEditedOrder(tx, orderId"),
    );
    const dlc = strip(
      fs.readFileSync(path.join(SRC, "orders/delivered-line-correction.ts"), "utf8"),
    );
    const lockFirst = dlc.slice(dlc.indexOf("async lockFirst(tx, inlineRet"));
    expect(lockFirst.indexOf("lockInlineReturnCustomer(")).toBeGreaterThan(-1);
    expect(lockFirst.indexOf("creditLock?.()")).toBeGreaterThan(
      lockFirst.indexOf("lockInlineReturnCustomer("),
    );
    expect(lockFirst.indexOf("creditLock?.()")).toBeLessThan(lockFirst.indexOf("voidDraftInTx("));
    // at-door: before the Order row `FOR UPDATE` and the stop NOWAIT lock
    expect(before(svc, '"orders.approveChangeRequestAtStop",', "lockCreditInTx(")).not.toMatch(
      ROW_LOCKS,
    );
    expect(svc.indexOf('lockCreditInTx(tx, "order.atDoorChange"')).toBeLessThan(
      svc.indexOf("FOR UPDATE`;", svc.indexOf('lockCreditInTx(tx, "order.atDoorChange"')),
    );
    // invoice raise (W-2009): the credit lock is the first statement of the edit tx and of the price-change tx
    const edit = strip(fs.readFileSync(path.join(SRC, "invoices/locked-invoice-edit.ts"), "utf8"));
    const load = edit.slice(edit.indexOf("export async function loadLockedInvoiceForEdit"));
    expect(load.indexOf("lockRaiseCredit(")).toBeGreaterThan(-1);
    expect(load.indexOf("lockRaiseCredit(")).toBeLessThan(load.search(ROW_LOCKS));
    const inv = strip(fs.readFileSync(path.join(SRC, "invoices/invoices.service.ts"), "utf8"));
    const price = inv.indexOf("lockRaiseCredit(tx");
    expect(price).toBeGreaterThan(-1);
    expect(price).toBeLessThan(inv.indexOf("lockInvoiceForPriceAdjustment(tx", price));
    // the judge-under-lock helper takes the lock, then reads
    const sites = strip(fs.readFileSync(path.join(SRC, "orders/credit-sites.ts"), "utf8"));
    const jul = sites.slice(sites.indexOf("export async function judgeCreditUnderLock"));
    expect(jul.indexOf("lockCreditInTx(")).toBeLessThan(jul.indexOf("judgeCreditAt("));
  });
});
