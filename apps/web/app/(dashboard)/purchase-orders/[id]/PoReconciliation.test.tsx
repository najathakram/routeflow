import * as React from "react";
import { render, screen, within } from "@testing-library/react";
import type { PurchaseOrderReconciliation } from "@routeflow/types";
import { PoReconciliation } from "./PoReconciliation";

let planFlag = { enabled: true, resolved: true, failed: false };
let queryState: { data?: PurchaseOrderReconciliation; isError: boolean; error?: unknown } = {
  isError: false,
};
let lastOpts: { enabled?: boolean } | undefined;
jest.mock("@/lib/api/plan-flags", () => ({ usePlanFlag: () => planFlag }));
jest.mock("@/lib/api/vendor-bills", () => ({
  usePoReconciliation: (_id: string, opts?: { enabled?: boolean }) => {
    lastOpts = opts;
    return queryState;
  },
}));
const names = new Map([["p1", { name: "Widget" }]]);

const qv = (qty: number, value: number) => ({ qty, value });
const recon = (over: Partial<PurchaseOrderReconciliation> = {}): PurchaseOrderReconciliation => ({
  poId: "po1",
  poNumber: "PO-1",
  bill: { id: "b1", billNumber: "INV-9", status: "APPROVED" as never, taxAmount: null },
  rows: [
    {
      productId: "p1",
      poLineCount: 1,
      ordered: qv(100, 1100),
      received: qv(80, 880),
      billed: qv(90, 990),
      variance: { ...qv(10, 110), valueWithinCent: false, qtyMatched: false },
    },
  ],
  notOnPo: [
    { productId: null, qty: 1, value: 15.5 },
    { productId: "p9", qty: 2, value: 4.25 },
  ],
  // rows + notOnPo add up: billed 990 + 15.50 + 4.25, variance 110 + 15.50 + 4.25.
  totals: { ordered: 1100, received: 880, billed: 1009.75, variance: 129.75, roundingCents: 0 },
  ...over,
});

beforeEach(() => {
  planFlag = { enabled: true, resolved: true, failed: false };
  queryState = { data: recon(), isError: false };
  lastOpts = undefined;
});

describe("PoReconciliation", () => {
  const cellsOf = (row: HTMLElement) =>
    within(row)
      .getAllByRole("cell")
      .map((c) => c.textContent);

  it("pins every value to its own column (ordered, received, billed, variance)", () => {
    render(<PoReconciliation poId="po1" nameById={names} />);
    const row = screen.getByRole("row", { name: /^Widget/ });
    expect(cellsOf(row)).toEqual([
      "Widget",
      "100",
      "$1,100.00",
      "80",
      "$880.00",
      "90",
      "$990.00",
      "+10",
      "+$110.00Over-billed",
    ]);
    const totals = screen.getByRole("row", { name: /Totals/ });
    expect(cellsOf(totals)).toEqual([
      "Totals",
      "",
      "$1,100.00",
      "",
      "$880.00",
      "",
      "$1,009.75",
      "",
      "+$129.75",
    ]);
  });

  it("W-3081: a total that is pure rounding is not coloured; a real one still is", () => {
    const tone = () =>
      within(screen.getByRole("row", { name: /Totals/ })).getByText("+$0.04").className;
    const totals = { ordered: 1100, received: 1100, billed: 1100.04, variance: 0.04 };
    queryState.data = recon({
      notOnPo: [],
      totals: { ...totals, roundingCents: 4, roundingOnly: true },
    });
    const { rerender } = render(<PoReconciliation poId="po1" nameById={names} />);
    expect(tone()).not.toMatch(/text-(danger|warning)/);
    queryState.data = recon({ notOnPo: [], totals: { ...totals, roundingCents: 4 } });
    rerender(<PoReconciliation poId="po1" nameById={names} />);
    expect(tone()).toContain("text-danger");
  });

  it("shows not-on-PO lines in the billed columns with a neutral label (the API sends ids, no names)", () => {
    render(<PoReconciliation poId="po1" nameById={names} />);
    const notOn = screen.getAllByRole("row", { name: /Not on PO/ });
    expect(notOn).toHaveLength(2);
    expect(cellsOf(notOn[0])).toEqual(["Not on PO", "", "1", "$15.50", "+1", "+$15.50"]);
    expect(cellsOf(notOn[1])).toEqual([
      "Not on PO: product not on this PO",
      "",
      "2",
      "$4.25",
      "+2",
      "+$4.25",
    ]);
  });

  it("shows a Rounding row only when roundingCents is non-zero", () => {
    const r = recon();
    r.totals = { ...r.totals, roundingCents: -1 };
    queryState = { data: r, isError: false };
    render(<PoReconciliation poId="po1" nameById={names} />);
    expect(
      within(screen.getByRole("row", { name: /Rounding/ })).getByText("−$0.01"),
    ).toBeInTheDocument();
  });

  it("labels under-billing as a warning with text", () => {
    const r = recon();
    r.rows[0].variance = { ...qv(-5, -55), valueWithinCent: false, qtyMatched: false };
    queryState = { data: r, isError: false };
    render(<PoReconciliation poId="po1" nameById={names} />);
    expect(screen.getByText("Under-billed")).toBeInTheDocument();
    expect(screen.getByText("−$55.00")).toBeInTheDocument();
  });

  it("shows no variance text when within a cent and quantities match", () => {
    const r = recon();
    r.rows[0].variance = { ...qv(0, 0.01), valueWithinCent: true, qtyMatched: true };
    r.totals = { ...r.totals, variance: 0.01 };
    queryState = { data: r, isError: false };
    render(<PoReconciliation poId="po1" nameById={names} />);
    const row = screen.getByRole("row", { name: /^Widget/ });
    expect(within(row).queryByText(/billed/i)).toBeNull();
    expect(within(row).queryByText(/\$0\.01/)).toBeNull();
    // Pinned: the server's within-a-cent flag hides the row, but the Totals variance stays the raw server value.
    expect(
      within(screen.getByRole("row", { name: /Totals/ })).getByText("+$0.01"),
    ).toBeInTheDocument();
  });

  it("is hidden with no live bill (none or voided)", () => {
    queryState = { data: recon({ bill: null, rows: [], notOnPo: [] }), isError: false };
    const { container } = render(<PoReconciliation poId="po1" nameById={names} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("is hidden when the bills flag is off, and does not fetch", () => {
    planFlag = { enabled: false, resolved: true, failed: false };
    queryState = { isError: false };
    const { container } = render(<PoReconciliation poId="po1" nameById={names} />);
    expect(container).toBeEmptyDOMElement();
    expect(lastOpts?.enabled).toBe(false);
  });

  it("does not fetch until the flag has loaded", () => {
    planFlag = { enabled: true, resolved: false, failed: false };
    queryState = { isError: false };
    const { container } = render(<PoReconciliation poId="po1" nameById={names} />);
    expect(container).toBeEmptyDOMElement();
    expect(lastOpts?.enabled).toBe(false);
  });

  it("shows nothing on a 403 (no FINANCE)", () => {
    queryState = { isError: true, error: { response: { status: 403 } } };
    const { container } = render(<PoReconciliation poId="po1" nameById={names} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows a could-not-load line on any other error", () => {
    queryState = { isError: true, error: { response: { status: 500 } } };
    render(<PoReconciliation poId="po1" nameById={names} />);
    expect(screen.getByRole("alert")).toHaveTextContent("Cost reconciliation could not be loaded.");
  });
});
