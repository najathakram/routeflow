import { INVOICE_LAYOUT_KEYS, parseInvoiceLayout, readInvoiceLayout } from "./invoice-layout";

const NAMES = Object.keys(INVOICE_LAYOUT_KEYS) as (keyof typeof INVOICE_LAYOUT_KEYS)[];

describe('parseInvoiceLayout (T1, guard: the `=== "true"` rule)', () => {
  // IF-4a: showAccountBalance is the one show key that defaults ON; only the stored string "false" turns it off.
  const DEFAULT_ON = "showAccountBalance";
  const NAMES_OFF_BY_DEFAULT = NAMES.filter((n) => n !== DEFAULT_ON);

  it.each(NAMES_OFF_BY_DEFAULT)('%s: only the string "true" hides', (name) => {
    const key = INVOICE_LAYOUT_KEYS[name];
    const cases: [Record<string, string | null | undefined>, boolean][] = [
      [{}, false],
      [{ [key]: "" }, false],
      [{ [key]: "false" }, false],
      [{ [key]: "TRUE" }, false],
      [{ [key]: "1" }, false],
      [{ [key]: null }, false],
      [{ [key]: undefined }, false],
      [{ [key]: "true" }, true],
    ];
    for (const [raw, expected] of cases) {
      const layout = parseInvoiceLayout(raw);
      expect(layout[name]).toBe(expected);
      // the other switches are untouched by this key
      for (const other of NAMES_OFF_BY_DEFAULT.filter((n) => n !== name))
        expect(layout[other]).toBe(false);
      expect(layout.showAccountBalance).toBe(true);
    }
  });

  it('IF-4a: showAccountBalance absent = ON; only the stored string "false" turns it off', () => {
    const key = INVOICE_LAYOUT_KEYS.showAccountBalance;
    const on: Record<string, string | null | undefined>[] = [
      {},
      { [key]: "" },
      { [key]: null },
      { [key]: undefined },
      { [key]: "true" },
      { [key]: "FALSE" },
    ];
    for (const raw of on) expect(parseInvoiceLayout(raw).showAccountBalance).toBe(true);
    expect(parseInvoiceLayout({ [key]: "false" }).showAccountBalance).toBe(false);
  });

  it('IF-4a: an empty store gives the account block on, in "owed" mode', () => {
    const layout = parseInvoiceLayout({});
    expect(layout.showAccountBalance).toBe(true);
    expect(layout.accountBalanceMode).toBe("owed");
    expect(layout.productTotalsPlaces).toEqual(["invoices", "orders", "counter"]); // W-2719
  });

  it("keys keep their stored names", () => {
    expect(INVOICE_LAYOUT_KEYS).toEqual({
      hideOriginalPrice: "invoice.hideOriginalPrice",
      hideBarcodes: "invoice.hideBarcodes",
      hidePerPiece: "invoice.hidePerPiece",
      hideSectionSubtotals: "invoice.hideSectionSubtotals",
      hideAmountPaid: "invoice.hideAmountPaid",
      hideBalanceDue: "invoice.hideBalanceDue",
      // SA-1197 (Q9) / IF-4a: the one show key that defaults ON (only the string "false" turns it off)
      showAccountBalance: "invoice.showAccountBalance",
      hideDueTerms: "invoice.hideDueTerms", // W-1486
      showPaymentInstructions: "invoice.showPaymentInstructions", // W-1486: a SHOW key, absent = off
      // W-1367 PR-3: a SHOW key on the same parse, so absent = off (no document changes until a tenant turns it on)
      showCategorySummary: "invoice.showCategorySummary",
    });
  });
});

describe("readInvoiceLayout (T2)", () => {
  it('issues one getAll("invoice.") and never a get', async () => {
    const getAll = jest.fn().mockResolvedValue({
      "invoice.hideBarcodes": "true",
      "invoice.defaultTerms": "Net 30",
    });
    const get = jest.fn();
    const layout = await readInvoiceLayout({ getAll, get } as never);
    expect(getAll).toHaveBeenCalledTimes(1);
    expect(getAll).toHaveBeenCalledWith("invoice.");
    expect(get).not.toHaveBeenCalled();
    expect(layout).toEqual({
      productTotalsPlaces: ["invoices", "orders", "counter"], // W-2719
      productLines: [],
      hideOriginalPrice: false,
      hideBarcodes: true,
      hidePerPiece: false,
      hideSectionSubtotals: false,
      hideAmountPaid: false,
      hideBalanceDue: false,
      showAccountBalance: true,
      hideDueTerms: false, // W-1486
      showPaymentInstructions: false,
      footerText: "",
      showCategorySummary: false,
      accountBalanceMode: "owed",
      accountBalancePlace: "due",
    });
  });
});
