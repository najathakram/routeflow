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
      billed: qv(100, 1100),
      variance: { ...qv(20, 220), valueWithinCent: false, qtyMatched: false },
    },
  ],
  notOnPo: [
    { productId: null, qty: 1, value: 15.5 },
    { productId: "p1", qty: 2, value: 4.25 },
  ],
  totals: { ordered: 1100, received: 880, billed: 1115.5, variance: 235.5, roundingCents: 0 },
  ...over,
});

beforeEach(() => {
  planFlag = { enabled: true, resolved: true, failed: false };
  queryState = { data: recon(), isError: false };
  lastOpts = undefined;
});

describe("PoReconciliation", () => {
  it("renders the variance and the totals row with exact values", () => {
    render(<PoReconciliation poId="po1" nameById={names} />);
    const row = screen.getByRole("row", { name: /^Widget/ });
    expect(within(row).getByText("+20")).toBeInTheDocument();
    expect(within(row).getByText("+$220.00")).toBeInTheDocument();
    expect(within(row).getByText("Over-billed")).toBeInTheDocument();
    const notOn = screen.getAllByRole("row", { name: /Not on PO/ });
    expect(notOn).toHaveLength(2);
    expect(within(notOn[0]).getByText("$15.50")).toBeInTheDocument();
    expect(within(notOn[0]).getByText("+$15.50")).toBeInTheDocument();
    expect(within(notOn[1]).getByText(/Widget/)).toBeInTheDocument();
    expect(within(notOn[1]).getAllByText("$4.25")).toHaveLength(1);
    expect(within(notOn[1]).getByText("+$4.25")).toBeInTheDocument();
    const totals = screen.getByRole("row", { name: /Totals/ });
    expect(within(totals).getByText("$880.00")).toBeInTheDocument();
    expect(within(totals).getByText("$1,115.50")).toBeInTheDocument();
    expect(within(totals).getByText("+$235.50")).toBeInTheDocument();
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
    queryState = { data: r, isError: false };
    render(<PoReconciliation poId="po1" nameById={names} />);
    const row = screen.getByRole("row", { name: /^Widget/ });
    expect(within(row).queryByText(/billed/i)).toBeNull();
    expect(within(row).queryByText(/\$0\.01/)).toBeNull();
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

  it("shows nothing on a 403 (no FINANCE)", () => {
    queryState = { isError: true, error: { response: { status: 403 } } };
    const { container } = render(<PoReconciliation poId="po1" nameById={names} />);
    expect(container).toBeEmptyDOMElement();
  });
});
