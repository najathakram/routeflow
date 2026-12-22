import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, within } from "@/test-utils/render";
import { BackorderReport } from "./BackorderReport";

/**
 * W-2476: the Backorder report prints the server's rows and computes nothing. "Ordered" (with its unit) and "Pieces short"
 * sit side by side and are never subtracted: the marker is in pieces, the ordered quantity in the line's own unit.
 */
let mockReport: unknown = null;
const useBackorderReport = jest.fn();
jest.mock("@/lib/api/finance", () => ({
  ...jest.requireActual("@/lib/api/finance"),
  useBackorderReport: (...a: unknown[]) => useBackorderReport(...a),
}));

const row = (over: Record<string, unknown> = {}) => ({
  orderItemId: "i1",
  orderId: "o1",
  orderNumber: "ORD-0001",
  orderDate: "2026-06-10T00:00:00.000Z",
  customerId: "c1",
  customerName: "Acme Foods",
  productId: "p1",
  productName: "Acme Rice 10kg",
  // a boxed line as stored: 3 Cases of 288 pieces (qty is TOTAL pieces)
  qty: 864,
  boxes: 3,
  pieces: 0,
  unitLabel: "Case",
  backorderedPieces: 6,
  orderStatus: "CONFIRMED",
  ...over,
});

beforeEach(() => {
  mockReport = { rows: [row()], truncated: false };
  useBackorderReport.mockImplementation(() => ({
    data: mockReport,
    isLoading: false,
    isFetching: false,
    isError: false,
    refetch: jest.fn(),
  }));
});

describe("W-2476: Backorder report", () => {
  it("labels Ordered and Pieces short side by side and shows each line's figures without subtracting", () => {
    renderWithProviders(<BackorderReport from="2026-06-01" to="2026-06-30" />);
    const table = screen.getByRole("table");
    const heads = within(table)
      .getAllByRole("columnheader")
      .map((h) => h.textContent);
    expect(heads).toEqual([
      "Order",
      "Date",
      "Customer",
      "Product",
      "Ordered",
      "Pieces short",
      "Status",
    ]);
    const tr = within(table).getByText("Acme Rice 10kg").closest("tr")!;
    expect(within(tr).getByText("3 Cases")).toBeInTheDocument();
    expect(within(tr).getByText("6")).toBeInTheDocument();
    expect(within(tr).getByText("ORD-0001").closest("a")).toHaveAttribute("href", "/orders/o1");
    expect(within(tr).getByText("Acme Foods").closest("a")).toHaveAttribute(
      "href",
      "/customers/c1",
    );
  });

  it("formats Ordered the way the order page does: boxes and pieces, never the raw piece total", () => {
    mockReport = {
      rows: [
        row({ orderItemId: "i1", productName: "Acme Boxed" }),
        row({
          orderItemId: "i2",
          productName: "Acme Split",
          qty: 27,
          boxes: 2,
          pieces: 3,
          unitLabel: null,
        }),
        row({
          orderItemId: "i3",
          productName: "Acme Units",
          qty: 5,
          boxes: null,
          pieces: null,
          unitLabel: "Piece",
        }),
      ],
      truncated: false,
    };
    renderWithProviders(<BackorderReport />);
    const table = screen.getByRole("table");
    const cell = (name: string) => within(within(table).getByText(name).closest("tr")!);
    expect(cell("Acme Boxed").getByText("3 Cases")).toBeInTheDocument();
    expect(cell("Acme Boxed").queryByText(/864/)).not.toBeInTheDocument();
    expect(cell("Acme Split").getByText("2 boxes + 3 pcs")).toBeInTheDocument();
    expect(cell("Acme Units").getByText("5 Piece")).toBeInTheDocument();
  });

  it("on a phone the same rows are cards: product, order, customer, Ordered and Pieces short", () => {
    mockReport = {
      rows: [row(), row({ orderItemId: "i2", productName: "Acme Beans", orderNumber: "ORD-0002" })],
      truncated: false,
    };
    renderWithProviders(<BackorderReport />);
    const table = screen.getByRole("table");
    expect(table.parentElement).toHaveClass("hidden", "sm:block");
    const cards = screen.getAllByRole("listitem");
    expect(cards).toHaveLength(2);
    expect(within(cards[0]).getByText("Acme Rice 10kg")).toBeInTheDocument();
    expect(within(cards[0]).getByText("ORD-0001").closest("a")).toHaveAttribute(
      "href",
      "/orders/o1",
    );
    expect(within(cards[0]).getByText("Acme Foods").closest("a")).toHaveAttribute(
      "href",
      "/customers/c1",
    );
    expect(cards[0].textContent).toContain("Ordered 3 Cases");
    expect(cards[0].textContent).toContain("Pieces short 6");
    expect(within(cards[1]).getByText("Acme Beans")).toBeInTheDocument();
  });

  it("shows no money column", () => {
    renderWithProviders(<BackorderReport />);
    expect(screen.queryByText(/price|total|amount|\$/i)).not.toBeInTheDocument();
  });

  it("shows an unlisted line by its name and a line with no unit label as a bare number", () => {
    mockReport = {
      rows: [
        row({
          productId: null,
          productName: "Acme custom tray",
          unitLabel: null,
          qty: 1.5,
          boxes: null,
          pieces: null,
        }),
      ],
      truncated: false,
    };
    renderWithProviders(<BackorderReport />);
    const tr = within(screen.getByRole("table")).getByText("Acme custom tray").closest("tr")!;
    expect(within(tr).getByText("1.5")).toBeInTheDocument();
  });

  it("says what the list is, in plain words", () => {
    renderWithProviders(<BackorderReport />);
    expect(
      screen.getByText(
        "Lines short at order time. Shows live orders unless you pick All. Older orders may not be marked.",
      ),
    ).toBeInTheDocument();
  });

  it("asks the server for live orders first, and for all when All is picked", async () => {
    const user = userEvent.setup();
    renderWithProviders(<BackorderReport from="2026-06-01" to="2026-06-30" />);
    expect(useBackorderReport).toHaveBeenLastCalledWith(
      expect.objectContaining({ from: "2026-06-01", to: "2026-06-30", status: "live" }),
    );
    await user.selectOptions(screen.getByLabelText("Show"), "all");
    expect(useBackorderReport).toHaveBeenLastCalledWith(expect.objectContaining({ status: "all" }));
  });

  it("an empty report says there are no backordered lines", () => {
    mockReport = { rows: [], truncated: false };
    renderWithProviders(<BackorderReport />);
    expect(screen.getByText("No backordered lines in this period")).toBeInTheDocument();
  });

  it("tells the reader when the list was cut short", () => {
    mockReport = { rows: [row()], truncated: true };
    renderWithProviders(<BackorderReport />);
    expect(screen.getByText(/Showing the first lines only/)).toBeInTheDocument();
  });

  it("shows the retry state when the read fails", () => {
    useBackorderReport.mockImplementation(() => ({
      data: undefined,
      isLoading: false,
      isFetching: false,
      isError: true,
      refetch: jest.fn(),
    }));
    renderWithProviders(<BackorderReport />);
    expect(screen.getByText("Failed to load report")).toBeInTheDocument();
  });

  it.each(["America/New_York"])(
    "shows a real orderDate as its own day, but an entered-at fallback in the viewer's zone, in %s",
    (tz) => {
      // jest's sandboxed process.env cannot move TZ, so the viewer's zone is applied where no zone is asked for
      const real = Date.prototype.toLocaleDateString;
      const spy = jest.spyOn(Date.prototype, "toLocaleDateString").mockImplementation(function (
        this: Date,
        l?: Intl.LocalesArgument,
        o?: Intl.DateTimeFormatOptions,
      ) {
        return real.call(this, l, { ...o, timeZone: o?.timeZone ?? tz });
      });
      try {
        mockReport = {
          rows: [
            // a chosen business day (exact UTC midnight): the same day in every zone
            row({
              orderItemId: "i1",
              productName: "Acme Day",
              orderDate: "2026-12-05T00:00:00.000Z",
            }),
            // no orderDate, so the API sent createdAt: 8 pm EST Dec 5 is 01:00Z Dec 6
            row({
              orderItemId: "i2",
              productName: "Acme Entered",
              orderDate: "2026-12-06T01:00:00.000Z",
            }),
          ],
          truncated: false,
        };
        renderWithProviders(<BackorderReport />);
        const table = screen.getByRole("table");
        const day = within(table).getByText("Acme Day").closest("tr")!;
        expect(within(day).getByText("Dec 5, 2026")).toBeInTheDocument();
        const entered = within(table).getByText("Acme Entered").closest("tr")!;
        const local = new Date("2026-12-06T01:00:00.000Z").toLocaleDateString("en-US", {
          month: "short",
          day: "numeric",
          year: "numeric",
        });
        expect(within(entered).getByText(local)).toBeInTheDocument();
        if (tz === "America/New_York") expect(local).toBe("Dec 5, 2026");
      } finally {
        spy.mockRestore();
      }
    },
  );
});
