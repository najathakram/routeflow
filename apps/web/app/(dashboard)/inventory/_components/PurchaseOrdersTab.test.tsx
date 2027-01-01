/**
 * Characterization tests for the purchase-order surface extracted from
 * inventory/page.tsx (LANE-U step 3 prefactor). They pin today's behaviour —
 * the boxed-line conversion, the row actions per status, the detail row, and the
 * create-PO submit payload — so the follow-up PO edit / from-scan steps change
 * it deliberately, never by accident.
 */
import * as React from "react";
import { render, screen, fireEvent, within } from "@testing-library/react";
import { PurchaseOrdersTab } from "./PurchaseOrdersTab";
import { CreatePOModal } from "./PurchaseOrdersCreateModal";
import { formatMoney } from "@/lib/format";
import { fmtCalendarDate } from "@/lib/formatting";
import { unitsLabel } from "@/lib/stock-label";
import {
  emptyPOLine,
  resolvePOLine,
  resolvePOLineAmounts,
  resolveStoredPOLineAmounts,
  toCreateItem,
  type PurchaseOrder,
} from "./purchase-orders-shared";

// W-1482 D3: marks a next/link Link (a plain anchor has no marker), so a full reload is detectable.
jest.mock("@/lib/hooks/useBusinessColumns", () => ({
  useBusinessColumns: () => ({ show: () => true, loading: false, picker: null }),
}));
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: any) => (
    <a href={href} data-next-link="" {...rest}>
      {children}
    </a>
  ),
}));

const toast = jest.fn();
jest.mock("@routeflow/ui/web", () => {
  const actual = jest.requireActual("@routeflow/ui/web");
  return { ...actual, useToast: () => ({ toast }) };
});

const sendMutate = jest.fn();
const closeMutate = jest.fn();
const createMutate = jest.fn();
const detailById: Record<string, unknown> = {};
let listData: unknown = { data: [] };
jest.mock("@/lib/api/inventory", () => ({
  usePurchaseOrders: () => ({ data: listData, isLoading: false }),
  usePurchaseOrder: (id: string) => ({ data: detailById[id], isLoading: false }),
  useSendPurchaseOrder: () => ({ mutate: sendMutate, isPending: false }),
  useClosePurchaseOrder: () => ({ mutate: closeMutate, isPending: false }),
  useCreatePurchaseOrder: () => ({ mutate: createMutate, isPending: false }),
  useUpdatePurchaseOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useStockPositions: () => ({
    data: new Map(),
    isLoading: false,
    isError: false,
    refetch: jest.fn(),
  }),
}));

// Create PO's scan bar and full-name sort read the product catalog; nothing matches here.
jest.mock("@/lib/api/products", () => ({
  useProducts: () => ({ data: { data: [] }, isFetching: false }),
}));

const supplier = { id: "s1", name: "Acme Supply", isActive: true };
const products = [
  { id: "p1", name: "Widget", sku: "W-1", unitsPerBox: null },
  { id: "p2", name: "Boxed Gadget", sku: "G-1", unitsPerBox: 12 },
];

function po(over: Partial<PurchaseOrder>): PurchaseOrder {
  return {
    id: "po1",
    poNumber: "PO-0001",
    supplier,
    status: "DRAFT",
    items: [],
    totalAmount: "120.00", // the API sends the raw Prisma Decimal (B719)
    expectedDate: "2026-10-01",
    createdAt: "2026-09-01",
    ...over,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  for (const k of Object.keys(detailById)) delete detailById[k];
  listData = { data: [] };
});

describe("resolvePOLine (pure)", () => {
  it("passes a non-boxed line through as typed", () => {
    const line = { ...emptyPOLine(), productId: "p1", qty: "5", unitCost: "2.5" };
    expect(resolvePOLine(line, 0)).toEqual({ qty: 5, unitCost: 2.5 });
    expect(resolvePOLine(line, 1)).toEqual({ qty: 5, unitCost: 2.5 });
  });

  it("converts a boxed line to a piece total and a per-piece cost", () => {
    const line = { ...emptyPOLine(), productId: "p2", boxes: "2", pieces: "3", unitCost: "24" };
    // 2 boxes of 12 + 3 pieces = 27 pcs; $24/box = $2/pc
    expect(resolvePOLine(line, 12)).toEqual({ qty: 27, unitCost: 2 });
  });

  it("rolls loose pieces over into whole boxes and truncates fractions", () => {
    const line = { ...emptyPOLine(), boxes: "1.9", pieces: "14", unitCost: "12" };
    expect(resolvePOLine(line, 12)).toEqual({ qty: 26, unitCost: 1 });
  });

  it("treats blank/garbage input as zero, never NaN", () => {
    expect(resolvePOLine(emptyPOLine(), 12)).toEqual({ qty: 0, unitCost: 0 });
    expect(resolvePOLine({ ...emptyPOLine(), qty: "abc", unitCost: "x" }, 0)).toEqual({
      qty: 0,
      unitCost: 0,
    });
  });
});

// PO line money: the total of a boxed line comes from the ENTERED case cost through the one pricing builder,
// never pieces x the rounded per-piece cost (1,000 boxes of 12 at $11.00: $11,000.00, not $11,000.40).
describe("resolvePOLineAmounts / toCreateItem (exact case cost)", () => {
  const boxes1000 = {
    ...emptyPOLine(),
    productId: "p2",
    boxes: "1000",
    pieces: "0",
    unitCost: "11",
  };

  it("1,000 boxes of 12 at $11.00 total exactly $11,000.00", () => {
    const a = resolvePOLineAmounts(boxes1000, 12);
    expect(a.totalCost).toBe(11000);
    expect(a.qtyOrdered).toBe(12000);
    expect(a.unitCost).toBe(0.9167); // costing only
    expect(a.qtyOrdered * a.unitCost).toBeCloseTo(11000.4, 6); // the figure the old route displayed and stored
  });

  it("loose pieces are prorated: 5 boxes + 6 pieces at $11.00 = $60.50", () => {
    expect(resolvePOLineAmounts({ ...boxes1000, boxes: "5", pieces: "6" }, 12).totalCost).toBe(
      60.5,
    );
  });

  it("a per-piece line is roundMoney(qty x unitCost)", () => {
    expect(
      resolvePOLineAmounts({ ...emptyPOLine(), qty: "3", unitCost: "0.3333" }, 0).totalCost,
    ).toBe(1);
  });

  it("an unusable entry is an all-zero line, never a throw", () => {
    expect(resolvePOLineAmounts(emptyPOLine(), 12).totalCost).toBe(0);
    expect(
      resolvePOLineAmounts({ ...emptyPOLine(), unitCost: "-5", boxes: "2" }, 12).totalCost,
    ).toBe(0);
  });

  it("the create payload for a boxed line is the ENTERED case figures; a per-piece line is unchanged", () => {
    expect(toCreateItem(boxes1000, 12)).toEqual({
      productId: "p2",
      packSize: 12,
      caseCost: 11,
      cases: 1000,
      loosePieces: 0,
    });
    expect(
      toCreateItem({ ...emptyPOLine(), productId: "p1", qty: "5", unitCost: "2.5" }, 0),
    ).toEqual({
      productId: "p1",
      qty: 5,
      unitCost: 2.5,
    });
  });
});

// A STORED line (POItem) carries the per-piece cost at 4 dp AND the exact document total the server wrote.
// Display must read the total, never re-multiply pieces x the rounded per-piece cost (#1199 / B677).
describe("resolveStoredPOLineAmounts (stored line, exact total)", () => {
  const stored1000 = { qtyOrdered: "12000", unitCost: "0.9167", totalCost: "11000.00" };

  it("1,000 cases of 12 stored at $11,000.00 display $11,000.00, not the $11,000.40 of qty x unitCost", () => {
    const a = resolveStoredPOLineAmounts(stored1000, 12);
    expect(a.totalCost).toBe(11000);
    expect(a.qtyOrdered).toBe(12000);
    expect(a.cases).toBe(1000);
    expect(a.caseCost).toBe(11);
    expect(Number(stored1000.qtyOrdered) * Number(stored1000.unitCost)).toBeCloseTo(11000.4, 6);
  });

  it("the stored total wins even where the 4 dp case cost could not rebuild it", () => {
    // 3,000 cases at $1,000.01: a case cost read back at 4 dp (0.3333) rebuilds to $999.90
    expect(
      resolveStoredPOLineAmounts(
        { qtyOrdered: "36000", unitCost: "0.0278", totalCost: "1000.01" },
        12,
      ).totalCost,
    ).toBe(1000.01);
  });

  it("a row with no stored total is rebuilt from the per-piece cost, honestly drifted", () => {
    const a = resolveStoredPOLineAmounts({ qtyOrdered: "12000", unitCost: "0.9167" }, 12);
    expect(a.totalCost).toBe(11000.4);
    expect(a.caseCost).toBe(11.0004);
  });

  it("a per-piece line is roundMoney(qty x unitCost), and the stored total still wins", () => {
    expect(resolveStoredPOLineAmounts({ qtyOrdered: "3", unitCost: "0.3333" }, 0).totalCost).toBe(
      1,
    );
    expect(
      resolveStoredPOLineAmounts({ qtyOrdered: "3", unitCost: "0.3333", totalCost: "1.00" }, 0)
        .totalCost,
    ).toBe(1);
  });

  it("an unusable row never throws: the stored total, else zero", () => {
    expect(
      resolveStoredPOLineAmounts({ qtyOrdered: "abc", unitCost: "x", totalCost: "12.34" }, 12)
        .totalCost,
    ).toBe(12.34);
    expect(resolveStoredPOLineAmounts({ qtyOrdered: "abc", unitCost: "x" }, 12).totalCost).toBe(0);
  });
});

describe("PurchaseOrdersTab", () => {
  it("shows the empty state", () => {
    render(<PurchaseOrdersTab suppliers={[supplier]} products={products} />);
    expect(screen.getByText("No purchase orders yet")).toBeInTheDocument();
  });

  it("each row names its View details and Edit buttons by PO number", () => {
    listData = {
      data: [
        po({ id: "a", poNumber: "PO-A", status: "DRAFT" }),
        po({ id: "b", poNumber: "PO-B", status: "DRAFT" }),
      ],
    };
    render(<PurchaseOrdersTab suppliers={[supplier]} products={products} />);
    for (const n of ["PO-A", "PO-B"]) {
      expect(screen.getByRole("button", { name: `View details for ${n}` })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: `Edit ${n}` })).toBeInTheDocument();
    }
  });

  it("each PO number links to its detail page", () => {
    listData = { data: [po({ id: "a", poNumber: "PO-A", status: "DRAFT" })] };
    render(<PurchaseOrdersTab suppliers={[supplier]} products={products} />);
    expect(screen.getByRole("link", { name: "PO-A" })).toHaveAttribute(
      "href",
      "/purchase-orders/a",
    );
  });

  it("offers Send on DRAFT, Receive on DRAFT/SENT/PARTIAL, and neither on CLOSED", () => {
    listData = {
      data: [
        po({ id: "a", poNumber: "PO-A", status: "DRAFT" }),
        po({ id: "b", poNumber: "PO-B", status: "SENT" }),
        po({ id: "c", poNumber: "PO-C", status: "PARTIAL" }),
        po({ id: "d", poNumber: "PO-D", status: "CLOSED" }),
      ],
    };
    render(<PurchaseOrdersTab suppliers={[supplier]} products={products} />);
    const row = (n: string) => screen.getByText(n).closest("tr") as HTMLElement;
    expect(within(row("PO-A")).getByTitle("Send to supplier")).toBeInTheDocument();
    expect(within(row("PO-A")).getByTitle("Receive")).toBeInTheDocument(); // W-3632
    expect(within(row("PO-B")).getByTitle("Receive")).toBeInTheDocument();
    expect(within(row("PO-C")).getByTitle("Receive")).toBeInTheDocument();
    expect(within(row("PO-D")).queryByTitle("Send to supplier")).toBeNull();
    expect(within(row("PO-D")).queryByTitle("Receive")).toBeNull();
    expect(within(row("PO-D")).getByText("Closed")).toBeInTheDocument();
    // W-1482 D: Receive opens the receive page, not a modal.
    expect(within(row("PO-B")).getByTitle("Receive")).toHaveAttribute(
      "href",
      "/purchase-orders/b/receive",
    );
  });

  it("offers Edit on every status except CLOSED, and it opens the edit modal", () => {
    listData = {
      data: [
        po({ id: "a", poNumber: "PO-A", status: "DRAFT" }),
        po({ id: "b", poNumber: "PO-B", status: "SENT" }),
        po({ id: "c", poNumber: "PO-C", status: "PARTIAL" }),
        po({ id: "r", poNumber: "PO-R", status: "RECEIVED" }),
        po({ id: "d", poNumber: "PO-D", status: "CLOSED" }),
      ],
    };
    render(<PurchaseOrdersTab suppliers={[supplier]} products={products} />);
    const row = (n: string) => screen.getByText(n).closest("tr") as HTMLElement;
    for (const n of ["PO-A", "PO-B", "PO-C", "PO-R"]) {
      expect(within(row(n)).getByTitle("Edit")).toBeInTheDocument();
    }
    expect(within(row("PO-D")).queryByTitle("Edit")).toBeNull();

    fireEvent.click(within(row("PO-C")).getByTitle("Edit"));
    expect(screen.getByText("Edit PO-C")).toBeInTheDocument();
  });

  it("renders the row total and expected date through the shared formatters", () => {
    listData = { data: [po({ id: "a", poNumber: "PO-A", status: "SENT", totalAmount: "120.00" })] };
    render(<PurchaseOrdersTab suppliers={[supplier]} products={products} />);
    const row = screen.getByText("PO-A").closest("tr") as HTMLElement;
    expect(within(row).getByText(formatMoney(120))).toBeInTheDocument();
    expect(within(row).getByText(fmtCalendarDate("2026-10-01"))).toBeInTheDocument();
    expect(within(row).getByText("Acme Supply")).toBeInTheDocument();
  });

  // B719 (#1485): the list read a `total` the API never sends, so every row showed $0.00.
  it("B719: the Total column shows the server's totalAmount (a numeric string), never $0.00", () => {
    listData = { data: [po({ id: "a", poNumber: "PO-A", status: "SENT", totalAmount: "123.45" })] };
    render(<PurchaseOrdersTab suppliers={[supplier]} products={products} />);
    const row = screen.getByText("PO-A").closest("tr") as HTMLElement;
    expect(within(row).getByText(formatMoney(123.45))).toBeInTheDocument();
    expect(within(row).queryByText(formatMoney(0))).toBeNull();
  });

  it("B719: with no stored total the row falls back to the sum of the lines' STORED totals", () => {
    listData = {
      data: [
        po({
          id: "a",
          poNumber: "PO-A",
          status: "DRAFT",
          totalAmount: null,
          items: [
            {
              id: "i1",
              productId: "p1",
              qtyOrdered: "3",
              qtyReceived: "0",
              unitCost: "10.0000",
              totalCost: "30.00",
            },
            {
              id: "i2",
              productId: "p2",
              qtyOrdered: "12",
              qtyReceived: "0",
              unitCost: "1.0417",
              totalCost: "12.50",
              packSize: 12,
            },
          ],
        }),
      ],
    };
    render(<PurchaseOrdersTab suppliers={[supplier]} products={products} />);
    const row = screen.getByText("PO-A").closest("tr") as HTMLElement;
    expect(within(row).getByText(formatMoney(42.5))).toBeInTheDocument();
  });

  it("W-1477 S3b: the row's Send to supplier opens the send dialog and emails that PO", () => {
    listData = {
      data: [
        po({
          id: "a",
          poNumber: "PO-A",
          status: "DRAFT",
          supplier: { ...supplier, email: "orders@acme.test" },
        }),
      ],
    };
    render(<PurchaseOrdersTab suppliers={[supplier]} products={products} />);
    fireEvent.click(screen.getByTitle("Send to supplier"));
    expect(sendMutate).not.toHaveBeenCalled();
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByLabelText("Email to")).toHaveValue("orders@acme.test");
    fireEvent.click(within(dialog).getByRole("button", { name: "Send" }));
    expect(sendMutate).toHaveBeenCalledWith(
      { id: "a", email: true, to: "orders@acme.test" },
      expect.any(Object),
    );
    expect(closeMutate).not.toHaveBeenCalled();
  });

  it("W-1477 S3b: a row whose supplier has no email cannot be sent from the list, and says why", () => {
    listData = { data: [po({ id: "a", poNumber: "PO-A", status: "DRAFT" })] };
    render(<PurchaseOrdersTab suppliers={[supplier]} products={products} />);
    const button = screen.getByTitle("Send to supplier");
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription("Add an email for this supplier to send the PO.");
  });

  it("D3: the row Receive is a client-side Link, named Receive, with a 44px hit target", () => {
    listData = { data: [po({ id: "b", poNumber: "PO-B", status: "SENT" })] };
    render(<PurchaseOrdersTab suppliers={[supplier]} products={products} />);
    const link = screen.getByRole("link", { name: /^Receive PO-B$/ });
    expect(link).toHaveAttribute("data-next-link");
    expect(link.className).toMatch(/min-h-\[44px\]/);
    expect(link.className).toMatch(/min-w-\[44px\]/);
  });

  it("D3: the expanded detail's Receive button is a client-side Link too", () => {
    listData = { data: [po({ id: "b", poNumber: "PO-B", status: "SENT" })] };
    detailById.b = po({ id: "b", status: "SENT" });
    render(<PurchaseOrdersTab suppliers={[supplier]} products={products} />);
    fireEvent.click(screen.getByTitle("View details"));
    const links = screen
      .getAllByRole("link", { name: /Receive/ })
      .filter((l) => l.getAttribute("href") === "/purchase-orders/b/receive");
    expect(links.length).toBe(2);
    for (const l of links) expect(l).toHaveAttribute("data-next-link");
  });

  it("expands a row into the detail with boxed quantities and Close on SENT", () => {
    listData = { data: [po({ id: "b", poNumber: "PO-B", status: "SENT" })] };
    detailById.b = po({
      id: "b",
      status: "SENT",
      notes: "Dock 3",
      items: [
        {
          id: "i1",
          productId: "p2",
          product: { id: "p2", name: "Boxed Gadget", unit: "ea" },
          qtyOrdered: "27",
          qtyReceived: "0",
          unitCost: "2",
        },
      ],
    });
    render(<PurchaseOrdersTab suppliers={[supplier]} products={products} />);
    fireEvent.click(screen.getByTitle("View details"));
    expect(screen.getByText("Boxed Gadget")).toBeInTheDocument();
    expect(screen.getByText(/Dock 3/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Close/ })).toBeInTheDocument();
    // boxed line: piece total with its box split, per-piece cost at 4dp, /pc suffix
    expect(screen.getByText(unitsLabel(27, 12))).toBeInTheDocument();
    expect(screen.getByText("$2.0000")).toBeInTheDocument();
    expect(screen.getByText("/pc")).toBeInTheDocument();
    expect(screen.getByText(formatMoney(27 * 2))).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Close/ }));
    expect(closeMutate).toHaveBeenCalledWith("b", expect.any(Object));
    expect(sendMutate).not.toHaveBeenCalled();
  });

  it("the detail subtotal of a boxed line is the stored exact total, not qty x per-piece cost (#1199)", () => {
    listData = {
      data: [po({ id: "c", poNumber: "PO-C", status: "SENT", totalAmount: "11000.00" })],
    };
    detailById.c = po({
      id: "c",
      status: "SENT",
      totalAmount: "11000.00",
      items: [
        {
          id: "i1",
          productId: "p2",
          product: { id: "p2", name: "Boxed Gadget", unit: "ea" },
          qtyOrdered: "12000",
          qtyReceived: "0",
          unitCost: "0.9167",
          totalCost: "11000.00",
          packSize: 12,
        },
      ],
    });
    render(<PurchaseOrdersTab suppliers={[supplier]} products={products} />);
    fireEvent.click(screen.getByTitle("View details"));
    expect(screen.getByText(unitsLabel(12000, 12))).toBeInTheDocument();
    expect(screen.getByText("$0.9167")).toBeInTheDocument();
    // the line subtotal and the row total agree on the exact document figure
    expect(screen.getAllByText(formatMoney(11000)).length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText(formatMoney(11000.4))).not.toBeInTheDocument();
  });
});

describe("CreatePOModal", () => {
  it("submits a boxed line as piece qty + per-piece cost", () => {
    const onClose = jest.fn();
    render(
      <CreatePOModal
        suppliers={[supplier]}
        products={products}
        onClose={onClose}
        defaultSupplierId="s1"
      />,
    );
    const selects = document.querySelectorAll("select"); // the dialog renders in a portal
    fireEvent.change(selects[1], { target: { value: "p2" } });
    fireEvent.change(screen.getByTitle("Boxes"), { target: { value: "2" } });
    fireEvent.change(screen.getByTitle("Extra pieces"), { target: { value: "3" } });
    fireEvent.change(screen.getByTitle("Cost per box"), { target: { value: "24" } });
    fireEvent.click(screen.getByRole("button", { name: "Create PO" }));
    expect(createMutate).toHaveBeenCalledWith(
      {
        supplierId: "s1",
        expectedDate: undefined,
        items: [{ productId: "p2", packSize: 12, caseCost: 24, cases: 2, loosePieces: 3 }],
        notes: undefined,
      },
      expect.any(Object),
    );
  });

  it("W-2088: opens as a named dialog, and Escape closes it", () => {
    const onClose = jest.fn();
    render(<CreatePOModal suppliers={[supplier]} products={products} onClose={onClose} />);
    const dialog = screen.getByRole("dialog", { name: "Create purchase order" });
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });

  it("the line table sits in the shared ScrollShadow scroller with a phone hint", () => {
    render(<CreatePOModal suppliers={[supplier]} products={products} onClose={jest.fn()} />);
    const scroller = screen.getByTestId("po-lines-scroll");
    expect(scroller.className).toMatch(/overflow-x-auto/);
    expect(scroller.querySelector("table")?.className).toMatch(/min-w-\[640px\]/);
    expect(scroller.parentElement?.querySelector("[data-scroll-hint='right']")).not.toBeNull();
    // it is a tab stop only while it overflows (jsdom has no layout, so it does not here)
    expect(scroller).not.toHaveAttribute("tabindex");
    expect(screen.getByText(/Swipe the table sideways/)).toBeInTheDocument();
  });

  it("W-2088: a click outside the dialog does not discard the order", () => {
    const onClose = jest.fn();
    render(<CreatePOModal suppliers={[supplier]} products={products} onClose={onClose} />);
    fireEvent.pointerDown(document.body);
    fireEvent.click(document.body);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Create purchase order" })).toBeInTheDocument();
  });

  it("warns and does not submit with no valid line", () => {
    render(
      <CreatePOModal
        suppliers={[supplier]}
        products={products}
        onClose={jest.fn()}
        defaultSupplierId="s1"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Create PO" }));
    expect(createMutate).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Validation" }));
  });
});

describe("purchase order list follows the shared cost rule", () => {
  const widget = {
    id: "i1",
    productId: "p1",
    product: { id: "p1", name: "Widget", unit: "ea" },
    qtyOrdered: "20",
    qtyReceived: "0",
  };
  const hiddenPo = po({
    id: "h",
    poNumber: "PO-H",
    status: "DRAFT",
    totalAmount: null,
    costVisible: false,
    items: [{ ...widget, unitCost: null, totalCost: null } as never],
  });

  it("a hidden total reads a dash, never $0.00, and Send to supplier is not offered", () => {
    listData = { data: [hiddenPo] };
    render(<PurchaseOrdersTab suppliers={[supplier]} products={products} />);
    const row = screen.getByText("PO-H").closest("tr") as HTMLElement;
    expect(within(row).getByText("Cost hidden")).toBeInTheDocument();
    expect(row.textContent).not.toMatch(/\$/);
    expect(within(row).queryByTitle("Send to supplier")).toBeNull();
  });

  it("the expanded row shows the lines with dashes for cost and subtotal", () => {
    listData = { data: [hiddenPo] };
    detailById.h = hiddenPo;
    render(<PurchaseOrdersTab suppliers={[supplier]} products={products} />);
    fireEvent.click(screen.getByTitle("View details"));
    expect(screen.getAllByText("Cost hidden")).toHaveLength(3); // total + cost + subtotal
    expect(document.body.textContent).not.toMatch(/\$0\.00|\$NaN/);
    expect(screen.queryByRole("button", { name: /Send to supplier/ })).toBeNull();
  });

  it("costVisible true or absent: the total and lines are unchanged", () => {
    listData = { data: [po({ id: "v", poNumber: "PO-V", costVisible: true })] };
    render(<PurchaseOrdersTab suppliers={[supplier]} products={products} />);
    expect(screen.getByText("$120.00")).toBeInTheDocument();
    expect(screen.queryByText("Cost hidden")).toBeNull();
  });
});
