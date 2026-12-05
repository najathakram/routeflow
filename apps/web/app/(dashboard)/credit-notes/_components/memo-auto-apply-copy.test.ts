import type { MemoAutoApplyResult } from "@routeflow/types";
import { amountAfterSave, beforeSaveLine, productsAfterSave } from "./memo-auto-apply-copy";

/** B1660 PR-3d: the Automatically apply credits words. Pure, so each sentence is pinned here. */
const result = (over: Partial<MemoAutoApplyResult> = {}): MemoAutoApplyResult => ({
  enabled: true,
  applications: [],
  remaining: 0,
  noUnpaidInvoices: false,
  held: false,
  ...over,
});
const app = (n: string, applied: number) => ({ invoiceId: `id-${n}`, invoiceNumber: n, applied });

describe("beforeSaveLine", () => {
  it("says the credit goes to the oldest unpaid invoice first, without naming one", () => {
    expect(beforeSaveLine("Acme", true)).toBe(
      "Automatically apply credits is on. This credit goes to Acme's oldest unpaid invoice first.",
    );
  });
  it("says so when nothing is unpaid", () => {
    expect(beforeSaveLine("Acme", false)).toMatch(/has no unpaid invoices/);
  });
});

describe("amountAfterSave", () => {
  const base = { creditNoteNumber: "CN-9", customerName: "Acme" };
  it("one invoice", () => {
    expect(
      amountAfterSave({ ...base, result: result({ applications: [app("INV-1", 30)] }) }).lines,
    ).toEqual(["CN-9 was used on INV-1, $30.00."]);
  });
  it("two invoices read oldest first", () => {
    expect(
      amountAfterSave({
        ...base,
        result: result({ applications: [app("INV-1", 30), app("INV-2", 10)] }),
      }).lines,
    ).toEqual(["CN-9 was used on INV-1, $30.00, and INV-2, $10.00 (oldest first)."]);
  });
  it("more than two: a total, not a list", () => {
    expect(
      amountAfterSave({
        ...base,
        result: result({ applications: [app("A", 10), app("B", 10), app("C", 5)] }),
      }).lines,
    ).toEqual(["Used $25.00 on 3 invoices."]);
  });
  it("credit left over", () => {
    expect(
      amountAfterSave({
        ...base,
        result: result({ applications: [app("INV-1", 30)], remaining: 10 }),
      }).lines,
    ).toEqual(["CN-9 was used on INV-1, $30.00.", "$10.00 is still on Acme's account."]);
  });
  it("no unpaid invoices", () => {
    expect(
      amountAfterSave({ ...base, result: result({ noUnpaidInvoices: true, remaining: 40 }) }).lines,
    ).toEqual(["Acme has no unpaid invoices.", "CN-9 is on Acme's account."]);
  });

  describe("given from INV-n", () => {
    const open = { id: "id-n", invoiceNumber: "INV-n", status: "SENT" };
    // R-1657: remaining 0 means the memo is fully APPLIED; the memo page opens Apply only for an ISSUED memo and has no
    // unapply, so "Use on INV-n instead" is a dead end and no target is returned at all.
    it("older invoices took it: 'wasn't used on INV-n', and no 'Use on' target exists", () => {
      const out = amountAfterSave({
        ...base,
        origin: open,
        result: result({ applications: [app("INV-old", 30), app("INV-x", 10)] }),
      });
      expect(out.lines).toContain("It wasn't used on INV-n because older invoices are unpaid.");
      expect(out).not.toHaveProperty("useOnInstead");
    });
    // R-1627 MUST-FIX 1 (R-1619 class): money left over means the pass SKIPPED INV-n (held or blocked), not that it ran
    // out, and applyToInvoice(INV-n) would answer 409 ORDER_REVIEW_REQUIRED. Offer nothing, say why.
    it("R-1627 probe: INV-n review-held, INV-old $30, memo $40 (remaining 10): no 'wasn't used because older', no Use on, a held-back line", () => {
      const out = amountAfterSave({
        ...base,
        origin: open,
        result: result({ applications: [app("INV-old", 30)], remaining: 10 }),
      });
      expect(out.lines.join(" ")).not.toMatch(/because older invoices are unpaid/);
      expect(out.lines).toEqual([
        "CN-9 was used on INV-old, $30.00.",
        "$10.00 is still on Acme's account.",
        "INV-n can't take a credit right now (for example, a price review is open on it).",
      ]);
    });
    it("R-1627: the pass ran out (remaining 0) before INV-n: the 'wasn't used' line stays, with no Use on target (R-1657)", () => {
      const out = amountAfterSave({
        ...base,
        origin: open,
        result: result({ applications: [app("INV-old", 40)], remaining: 0 }),
      });
      expect(out.lines).toContain("It wasn't used on INV-n because older invoices are unpaid.");
      expect(out).not.toHaveProperty("useOnInstead");
    });
    it("it reached INV-n: no 'wasn't used' line", () => {
      const out = amountAfterSave({
        ...base,
        origin: open,
        result: result({
          applications: [app("INV-n", 40)].map((a) => ({ ...a, invoiceId: "id-n" })),
        }),
      });
      expect(out.lines.join(" ")).not.toMatch(/wasn't used/);
    });
    // R-1619 / T11: a paid origin is never named
    it.each(["PAID", undefined])("a %s origin is never named", (status) => {
      const out = amountAfterSave({
        ...base,
        origin: { id: "id-n", invoiceNumber: "INV-n", status },
        result: result({ applications: [app("INV-old", 30)], remaining: 10 }),
      });
      expect(out.lines.join(" ")).not.toMatch(/INV-n/);
    });
    it("unpaid invoices exist but every one is held or blocked: the credit stays, with the reason, never 'no unpaid invoices' (n-2)", () => {
      const out = amountAfterSave({ ...base, origin: open, result: result({ remaining: 40 }) });
      expect(out.lines).toEqual([
        "CN-9 is on Acme's account.",
        "Acme's unpaid invoices can't take a credit right now (for example, a price review is open on them), so it stays on the account.",
      ]);
      expect(out.lines.join(" ")).not.toMatch(/no unpaid invoices|INV-n/);
    });
  });
});

describe("productsAfterSave (R-1652, R-1655)", () => {
  const base = { creditNoteNumber: "CN-9", customerName: "Acme" };
  it("settle's share is amount - remaining - applications, named by the chosen invoice (T12)", () => {
    expect(
      productsAfterSave({
        ...base,
        amount: 40,
        settledInvoiceNumber: "INV-n",
        result: result({ applications: [app("INV-old", 10)], remaining: 0 }),
      }),
    ).toEqual(["CN-9 was used on INV-n, $30.00, and INV-old, $10.00."]); // not "(oldest first)": settle placed $30
  });
  it("(oldest first) only when the pass placed every dollar (T15)", () => {
    expect(
      productsAfterSave({
        ...base,
        amount: 40,
        settledInvoiceNumber: "INV-n",
        result: result({ applications: [app("INV-a", 20), app("INV-b", 20)], remaining: 0 }),
      }),
    ).toEqual(["CN-9 was used on INV-a, $20.00, and INV-b, $20.00 (oldest first)."]);
  });
  it("never names a paid origin: settle placed nothing, so only the pass's invoices appear (T15)", () => {
    const lines = productsAfterSave({
      ...base,
      amount: 40,
      settledInvoiceNumber: "INV-n",
      result: result({ applications: [app("INV-old", 30)], remaining: 10 }),
    });
    expect(lines).toEqual([
      "CN-9 was used on INV-old, $30.00.",
      "$10.00 is still on Acme's account.",
    ]);
    expect(lines.join(" ")).not.toMatch(/INV-n|wasn't used/);
  });
  it("a held note is kept for its order (T13)", () => {
    expect(
      productsAfterSave({ ...base, amount: 40, result: result({ held: true, remaining: 40 }) }),
    ).toEqual(["CN-9 is kept for Acme's open order and will be used on its invoice."]);
  });
  it("with no invoice named, settle's share reads 'the invoice for this order'", () => {
    expect(
      productsAfterSave({
        ...base,
        amount: 40,
        result: result({ applications: [app("INV-old", 10)], remaining: 0 }),
      })[0],
    ).toBe("CN-9 was used on the invoice for this order, $30.00, and INV-old, $10.00.");
  });
  it("settle placed part, the pass nothing, every open invoice held: remainder plus the reason", () => {
    const lines = productsAfterSave({
      ...base,
      amount: 40,
      settledInvoiceNumber: "INV-n",
      result: result({ remaining: 10 }),
    });
    expect(lines[0]).toBe("CN-9 was used on INV-n, $30.00.");
    expect(lines[1]).toBe("$10.00 is still on Acme's account.");
    expect(lines[2]).toMatch(/can't take a credit right now/);
    expect(lines.join(" ")).not.toMatch(/no unpaid invoices/);
  });
  it("never says 'wasn't used on INV-n because older invoices are unpaid' in products mode", () => {
    const lines = productsAfterSave({
      ...base,
      amount: 40,
      settledInvoiceNumber: "INV-n",
      result: result({ applications: [app("INV-old", 10)] }),
    });
    expect(lines.join(" ")).not.toMatch(/because older invoices/);
  });
});
