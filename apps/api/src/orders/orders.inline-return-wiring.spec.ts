import fs from "node:fs";
import path from "node:path";

/**
 * #2094 PR-A / SA-221: source pins on where OrdersService.create() calls the inline-return glue, and
 * on what must NOT sit inside the order transaction. Behavior is proven in the DB specs; these pins
 * fail the moment someone reorders the calls (the lock-order and retry-loop rules are order rules).
 * Comments are stripped so prose that names a call is fine.
 */
const strip = (code: string) =>
  code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
const service = strip(fs.readFileSync(path.join(__dirname, "orders.service.ts"), "utf8"));

const methodBody = (name: string) => {
  const start = service.indexOf(`async ${name}(`);
  expect(start).toBeGreaterThan(-1);
  const rest = service.slice(start + 1);
  const next = rest.search(/\n  (private |public |static )?(async )?[A-Za-z_]+\(/);
  return service.slice(start, next === -1 ? undefined : start + 1 + next);
};

describe("OrdersService.create(): inline-return call order (#2094)", () => {
  const body = methodBody("create");
  const at = (needle: string) => {
    const i = body.indexOf(needle);
    expect(i).toBeGreaterThan(-1);
    return i;
  };
  // The loop's `break;` (its trailing comment is stripped): the order tx has committed by here.
  const commit = () => {
    const i = body.indexOf("break;", at("for (let attempt"));
    expect(i).toBeGreaterThan(-1);
    return i;
  };

  it("the guard (prepareInlineReturn) is the first thing done, before any read of the customer", () => {
    expect(at("prepareInlineReturn(")).toBeLessThan(at("customer.findUnique("));
  });

  it("the credit-note number is reserved ONCE, before the P2002 retry loop, never inside it", () => {
    const reserve = at("reserveReturnNo(");
    const loop = at("for (let attempt");
    expect(reserve).toBeLessThan(loop);
    expect(body.split("reserveReturnNo(").length - 1).toBe(1);
  });

  it("the customer advisory lock is the FIRST statement of the order tx: before the stock rows and the order write; the order number is taken before that tx", () => {
    const lock = at("lockInlineReturnCustomer(");
    expect(lock).toBeGreaterThan(at("for (let attempt"));
    expect(at("nextOrderNumberFor(")).toBeLessThan(lock);
    expect(at("nextOrderNumberFor(")).toBeGreaterThan(at("for (let attempt"));
    expect(lock).toBeLessThan(at("decrementStockForSale("));
    expect(lock).toBeLessThan(at("tx.order.create("));
  });

  it("the return is applied AFTER the order and its lines exist, inside the same tx callback", () => {
    expect(at("applyReturn(")).toBeGreaterThan(at("tx.order.create("));
    expect(at("applyReturn(")).toBeLessThan(commit());
  });

  it("the credit event is emitted only after the loop (after the commit)", () => {
    expect(at("emitInlineReturnCredit(")).toBeGreaterThan(commit());
  });

  it("an Idempotency-Key replay must find THIS returnKey on the order: both the pre-check and the P2002 winner path assert it before returning", () => {
    const calls = body.split("replayAfterCheck(").length - 1;
    expect(calls).toBe(2);
    const first = at("replayAfterCheck(");
    expect(first).toBeLessThan(at("for (let attempt")); // the pre-check
    expect(body.indexOf("replayAfterCheck(", first + 1)).toBeGreaterThan(at("for (let attempt")); // the winner path
  });

  it("a deadlock, serialization failure or lock timeout on a create (with or without a return) re-runs the whole tx via retryStockTx, inside the P2002 loop (the reserved number is reused)", () => {
    const retry = at('"orders.create"');
    expect(retry).toBeGreaterThan(at("for (let attempt"));
    expect(retry).toBeLessThan(at("lockInlineReturnCustomer(")); // the whole tx is inside the retried callback
    expect(retry).toBeLessThan(at("catch (e")); // the P2002 handler wraps it
    expect(body).not.toContain("txConflictState("); // the inline-return-only conflict branch is gone
    expect(body).not.toContain("conflictBackoff");
  });

  it("an order that carries a return is never a candidate for the auto-merge sweep", () => {
    expect(body).toMatch(/skipAutoMerge:[^,]*!!inlineRet/);
  });

  it("the existing appliedCreditNotes sync keeps its OWN Serializable tx, outside the order tx (SA-221 change 1)", () => {
    // SA-706 MUST 2: create() hands the credit tx to the shared helper (Order lock first, retried).
    // B1201: via syncCreateCredits. It is called ONLY from the tail: a keyed replay never writes credits.
    expect(body.split("syncCreateCredits(").length - 1).toBe(1);
    expect(body.indexOf("syncCreateCredits(")).toBeGreaterThan(commit());
    const firstReplayExit = body.indexOf("replayAfterCheck(");
    expect(body.slice(0, body.lastIndexOf("replayAfterCheck(") + 200)).not.toContain(
      "syncCreateCredits(",
    );
    expect(firstReplayExit).toBeGreaterThan(-1);
    expect(methodBody("syncCreateCredits")).toContain("syncAndSettleOrderCredits(");
    const helper = methodBody("syncAndSettleOrderCredits");
    expect(helper).toContain('isolationLevel: "Serializable"');
    expect(helper.indexOf("lockOrderRow(")).toBeLessThan(
      helper.indexOf("syncOrderCreditSelections("),
    );
  });

  it("nothing between the customer lock and the commit takes another advisory lock or a tx-less recompute", () => {
    const window = body.slice(at("lockInlineReturnCustomer("), commit());
    for (const forbidden of [
      "withAdvisoryLock",
      "withOrderRecomputeLock",
      "recomputeOrderFromInvoices",
    ]) {
      expect(window).not.toContain(forbidden);
    }
  });
});

describe("the staff merge branch carries the inlineReturn to updateOrderItems (#2094)", () => {
  const controller = strip(fs.readFileSync(path.join(__dirname, "orders.controller.ts"), "utf8"));

  it("threads dto.inlineReturn into the merge's foldDto, so it lands on the winner in the same tx", () => {
    const fold = controller.indexOf("const foldDto = {");
    expect(fold).toBeGreaterThan(-1);
    expect(controller.slice(fold, fold + 900)).toContain("inlineReturn: dto.inlineReturn");
  });

  it("a merge replay checks the return on EVERY key hit, verified or not (Opus R); #2424: the whole return, items included", () => {
    const call = controller.indexOf("findOrderIdByIdempotencyKey(");
    expect(call).toBeGreaterThan(-1);
    const args = controller.slice(call, call + 300);
    expect(args).toMatch(/dto\.inlineReturn,/); // the lines (key + items + reason), not the bare key
    expect(args).not.toContain("dto.inlineReturn?.returnKey");
  });

  it("never refuses a merge for carrying one any more", () => {
    expect(controller).not.toContain("if (dto.inlineReturn)");
  });
});

describe("OrdersService.updateOrderItems(): inline-return call order (#2094)", () => {
  const body = methodBody("updateOrderItems");
  const at = (needle: string, from = 0) => {
    const i = body.indexOf(needle, from);
    expect(i).toBeGreaterThan(-1);
    return i;
  };

  it("the guard runs before any further read: before the unit-aware edit fence", () => {
    expect(at("prepareInlineReturn(")).toBeLessThan(at("assertOrderEditAllowed("));
  });

  it("the customer advisory lock is the tx's FIRST statement: before the Order FOR UPDATE and every write", () => {
    const lock = at("dl.lockFirst(");
    expect(lock).toBeLessThan(at("lockEditedOrder(tx, orderId")); // the Order FOR UPDATE (replace-after-delivery.ts)
    expect(lock).toBeLessThan(at("tx.orderItem.findMany("));
  });

  it("the return is applied AFTER the order's new total is written and BEFORE the tx returns", () => {
    const apply = at("applyReturn(");
    expect(apply).toBeGreaterThan(at("tx.order.update("));
    expect(apply).toBeLessThan(at("return { subtotal, tax, total, shouldRevert, shippingFee }"));
  });

  it("the return is validated BEFORE the un-tx'd linked-invoice revert commits (B215 class); the CN number is reserved after the license guard and before the tx", () => {
    const pre = at("preflightInlineReturn(");
    const revert = at("revertLinkedInvoicesForOrderEdit(orderId, undefined, {");
    expect(pre).toBeLessThan(revert);
    const reserve = at("reserveEditReturnNumber(");
    expect(reserve).toBeGreaterThan(at("authGuard.assertAuthorizedOrThrow("));
    expect(reserve).toBeGreaterThan(revert);
    expect(reserve).toBeLessThan(at("dl.lockFirst("));
    expect(body.split("reserveEditReturnNumber(").length - 1).toBe(1);
  });

  it("the edit tx re-runs on a lock error / write conflict via retryStockTx (every edit, SA-767 r-note 3), with the SAME reserved number (SA-340)", () => {
    const retry = at("runEditTx(");
    expect(at("reserveEditReturnNumber(")).toBeLessThan(retry); // reserved ONCE, ahead of the retried tx
    expect(retry).toBeLessThan(at("dl.lockFirst(")); // the whole tx is inside the retried callback
    expect(body.slice(retry, retry + 60)).not.toContain("inlineRet"); // no return gate: plain edits retry too
  });

  it("the credit gate is re-read after the credit is applied, in the same tx", () => {
    const apply = at("applyReturn(");
    expect(body.slice(apply, apply + 800)).toContain("await creditGate()");
  });

  it("the credit event is emitted after the commit and before the post-commit reconcile", () => {
    const emit = at("emitInlineReturnCredit(");
    expect(emit).toBeGreaterThan(at("applyReturn("));
    expect(emit).toBeLessThan(at("this.reconcileOrderAfterEdit("));
  });

  it("nothing between the customer lock and the commit takes another advisory lock or a tx-less recompute", () => {
    const window = body.slice(at("dl.lockFirst("), at("emitInlineReturnCredit("));
    for (const forbidden of [
      "withAdvisoryLock",
      "withOrderRecomputeLock",
      "recomputeOrderFromInvoices",
    ]) {
      expect(window).not.toContain(forbidden);
    }
  });
});

describe("delivered-line-correction.ts lockFirst (SA-1506 M5): the edit tx's first statement", () => {
  const src = strip(fs.readFileSync(path.join(__dirname, "delivered-line-correction.ts"), "utf8"));
  const start = src.indexOf("async lockFirst(");
  const body = src.slice(start, src.indexOf("async assertLocked(", start));

  it("takes the returns lock for the correct class, then the inline-return customer lock", () => {
    expect(start).toBeGreaterThan(-1);
    const returns = body.indexOf("lockReturnCustomersOf(");
    const customer = body.indexOf("lockInlineReturnCustomer(");
    expect(returns).toBeGreaterThan(-1);
    expect(customer).toBeGreaterThan(returns);
  });

  it("is the first call of the edit tx, before the Order FOR UPDATE", () => {
    const edit = methodBody("updateOrderItems");
    expect(edit.indexOf("dl.lockFirst(")).toBeLessThan(edit.indexOf("lockEditedOrder(tx, orderId"));
  });
});
