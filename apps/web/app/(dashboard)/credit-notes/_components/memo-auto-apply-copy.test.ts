import type { MemoAutoApplyResult } from "@routeflow/types";
import {
  amountAfterSave,
  beforeSaveLine,
  oldestUnpaid,
  productsAfterSave,
} from "./memo-auto-apply-copy";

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

describe("oldestUnpaid", () => {
  const a = { invoiceNumber: "INV-2", issueDate: "2026-11-01" };
  const b = { invoiceNumber: "INV-1", issueDate: "2026-11-01" };
  const c = { invoiceNumber: "INV-9", issueDate: "2026-10-01" };
  it("is the earliest issue date, then the lowest invoice number", () => {
    expect(oldestUnpaid([a, b, c], true)).toBe(c);
    expect(oldestUnpaid([a, b], true)).toBe(b);
  });
  it("names none when the list is not complete or empty", () => {
    expect(oldestUnpaid([a], false)).toBeNull();
    expect(oldestUnpaid([], true)).toBeNull();
  });
});

describe("beforeSaveLine", () => {
  it("names the oldest unpaid invoice", () => {
    expect(beforeSaveLine("Acme", { invoiceNumber: "INV-3" }, true)).toBe(
      "Automatically apply credits is on. This credit goes to Acme's oldest unpaid invoice first (INV-3).",
    );
  });
  it("drops the number when the list is not complete", () => {
    expect(beforeSaveLine("Acme", null, true)).toBe(
      "Automatically apply credits is on. This credit goes to Acme's oldest unpaid invoice first.",
    );
  });
  it("says so when nothing is unpaid", () => {
    expect(beforeSaveLine("Acme", null, false)).toMatch(/has no unpaid invoices/);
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
    it("older invoices took it: 'wasn't used on INV-n' and 'Use on INV-n instead'", () => {
      const out = amountAfterSave({
        ...base,
        origin: open,
        result: result({ applications: [app("INV-old", 30), app("INV-x", 10)] }),
      });
      expect(out.lines).toContain("It wasn't used on INV-n because older invoices are unpaid.");
      expect(out.useOnInstead).toBe(open);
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
      expect(out.useOnInstead).toBeNull();
    });
    // R-1619 / T11: a paid origin is never named
    it.each(["PAID", undefined])("a %s origin is never named", (status) => {
      const out = amountAfterSave({
        ...base,
        origin: { id: "id-n", invoiceNumber: "INV-n", status },
        result: result({ applications: [app("INV-old", 30)], remaining: 10 }),
      });
      expect(out.lines.join(" ")).not.toMatch(/INV-n/);
      expect(out.useOnInstead).toBeNull();
    });
    it("unpaid invoices exist but every one is held or blocked: the credit stays, with the reason, never 'no unpaid invoices' (n-2)", () => {
      const out = amountAfterSave({ ...base, origin: open, result: result({ remaining: 40 }) });
      expect(out.lines).toEqual([
        "CN-9 is on Acme's account.",
        "Acme's unpaid invoices can't take a credit right now (for example, a price review is open on them), so it stays on the account.",
      ]);
      expect(out.lines.join(" ")).not.toMatch(/no unpaid invoices|INV-n/);
      expect(out.useOnInstead).toBeNull(); // the same hold would refuse it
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
