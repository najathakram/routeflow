import fs from "node:fs";
import path from "node:path";

/**
 * #2094 PR-A / SA-221: source pins on the lock discipline of the in-order inline-return path.
 * House lock order: advisory (order-merge -> returns.customer) -> Return -> Order -> Invoice ->
 * rows (SA-214). These services run INSIDE a caller's transaction that already holds the Order
 * row, so none of them may take a session advisory lock, the order-recompute lock, or the tx-less
 * `recomputeOrderFromInvoices` (which opens its own connection and would wait on a row this very
 * transaction holds). Comments are stripped first so prose that names a forbidden call is fine.
 */
const SRC = path.resolve(__dirname, "..");
const stripComments = (code: string) =>
  code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
const read = (rel: string) => stripComments(fs.readFileSync(path.join(SRC, rel), "utf8"));

const FORBIDDEN = ["withAdvisoryLock", "withOrderRecomputeLock", "recomputeOrderFromInvoices"];

describe.each(["returns/inline-returns.service.ts", "returns/inline-returns-quote.service.ts"])(
  "%s never takes a lock or recompute that could invert the lock order (#2094)",
  (file) => {
    it.each(FORBIDDEN)("does not call %s", (name) => {
      expect(read(file)).not.toContain(name);
    });
  },
);

// credit-notes.service.ts: the helpers an inline return runs inside its caller's tx (insertCreditNoteInTx and the rest)
// take no lock. The ONE session lock lives in create(), whose only callers (the controller and returns.service after its
// claim committed) hold no transaction: it is taken before the Serializable tx and before any row lock (T1e).
// The create() lock is only safe while no caller holds a transaction: a new caller of the credit-note service's create(
// fails this pin until its author checks that (and adds the file here).
describe("the callers of the credit-note service's create() hold no transaction (T1e)", () => {
  const walk = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) return e.name === "node_modules" ? [] : walk(full);
      return /\.ts$/.test(e.name) && !/\.(spec|test)\.ts$/.test(e.name) ? [full] : [];
    });
  it("are exactly the controller and returns.service (after its claim committed)", () => {
    const callers = walk(SRC)
      .filter((f) =>
        /\b(creditNotes|creditNotesService)\.create\(/.test(
          stripComments(fs.readFileSync(f, "utf8")),
        ),
      )
      .map((f) => path.relative(SRC, f).split(path.sep).join("/"))
      .sort();
    expect(callers).toEqual([
      "credit-notes/credit-notes.controller.ts",
      "returns/returns.service.ts",
    ]);
  });
});

describe("credit-notes/credit-notes.service.ts: the one session lock is in create() only (#2094, T1e)", () => {
  const code = read("credit-notes/credit-notes.service.ts");
  const start = code.indexOf("async create(");
  const end = code.indexOf("\n  async ", start + 10);
  it.each(["withOrderRecomputeLock", "recomputeOrderFromInvoices"])("does not call %s", (name) => {
    expect(code).not.toContain(name);
  });
  it("calls withAdvisoryLock exactly once, inside create()", () => {
    expect(start).toBeGreaterThan(-1);
    expect(code.split("withAdvisoryLock(").length - 1).toBe(1);
    const at = code.indexOf("withAdvisoryLock(");
    expect(at).toBeGreaterThan(start);
    expect(at).toBeLessThan(end > 0 ? end : code.length);
  });
});

describe("the customer advisory lock is only ever the xact lock on the caller's own tx", () => {
  it("captureInTx does not acquire it (the caller does, first, before any row lock)", () => {
    const code = read("returns/inline-returns.service.ts");
    const body = code.slice(
      code.indexOf("async captureInTx("),
      code.indexOf("async captureAndIssueInTx("),
    );
    expect(body.length).toBeGreaterThan(200);
    expect(body).not.toContain("acquireLock");
  });
});

describe("lockCustomerInTx is the transaction-scoped xact lock on the caller's own tx (#2094)", () => {
  const code = read("returns/inline-returns.service.ts");
  const start = code.indexOf("async lockCustomerInTx(");
  const body = code.slice(start, code.indexOf("reserveCreditNoteNumber()", start));

  it("takes the xact lock through IdempotencyService.acquireLock on the caller's tx", () => {
    expect(start).toBeGreaterThan(-1);
    expect(body).toContain("this.idempotency.acquireLock(");
    expect(body).toContain("returnCustomerLockKey(");
  });

  it("never opens a session lock or a transaction of its own", () => {
    for (const forbidden of ["withAdvisoryLock", "tenantTransaction", "$transaction"]) {
      expect(body).not.toContain(forbidden);
    }
  });
});

describe("SA-1090 (1): the standalone capture() composes the mint into its own transaction", () => {
  const code = read("returns/inline-returns.service.ts");
  const start = code.indexOf("async capture(");
  const body = code.slice(start, code.indexOf("private async issueCreditInTx(", start));

  it("a STORE_CREDIT capture goes through captureAndIssueInTx, with the standalone (uncapped) intent", () => {
    expect(start).toBeGreaterThan(-1);
    expect(body).toContain(
      "this.captureAndIssueInTx(tx, dto, user, { capIntentToOrderBalance: false })",
    );
  });

  it("the capture transaction carries the 15 s budget and maps the retryable failures to refundBusy()", () => {
    expect(body).toContain("INLINE_CAPTURE_TX_TIMEOUT_MS");
    expect(code).toContain("INLINE_CAPTURE_TX_TIMEOUT_MS = 15_000");
    for (const helper of [
      "isTransactionExpired(err)",
      "isLockUnavailableError(err)",
      "txConflictState(err)",
      "refundBusy()",
    ]) {
      expect(body).toContain(helper);
    }
  });
});
