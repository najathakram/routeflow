import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import type { PriceHistoryResponse, PriceSummaryResponse } from "@/lib/api/price-history";
import { InvoiceLinePriceHistory } from "./InvoiceLinePriceHistory";

/** I-214 RF-INV-01 (T7, T8 and Rev 05 criteria 1, 4): the leaf that puts last prices on the Rate cell. */

const mockGet = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: (...args: unknown[]) => mockGet(...args) },
}));

const CUSTOMER = { id: "cust-1", businessName: "Acme Co" };
const CASE_LINE = {
  key: "k1",
  productId: "prod-1",
  description: "Cola",
  unitsPerBox: 12,
};
const SUMMARY: PriceSummaryResponse = {
  "prod-1": {
    last3: [
      {
        date: "2026-09-26T12:00:00.000Z",
        unitPrice: 18.75,
        unitLabel: "Case",
        unitsPerBox: 12,
        salePack: 12,
      },
    ],
    low: 18.75,
    high: 18.75,
  } as PriceSummaryResponse[string],
};
const ready = (data: PriceSummaryResponse | undefined) => ({
  data,
  isSuccess: data !== undefined,
  isPlaceholderData: false,
});
const onUse = jest.fn();

const history = (): PriceHistoryResponse =>
  ({
    customerId: "cust-1",
    customerName: "Acme Co",
    productId: "prod-1",
    productName: "Cola",
    costVisible: false,
    rows: [
      {
        date: "2026-09-26T12:00:00.000Z",
        source: "INVOICE",
        unitPrice: 18.75,
        unitLabel: "Case",
        unitsPerBox: 12,
        salePack: 12,
        qty: 1,
        boxes: 1,
        pieces: 0,
        avgCostAtSale: null,
        invoiceId: "i1",
        invoiceNumber: "INV-1",
        orderId: "o1",
        orderNumber: "ORD-1",
        priceType: null,
      },
    ],
    summaries: [],
    references: { listPrice: null, tierPrice: null, changeSinceLast: null },
  }) as PriceHistoryResponse;

beforeEach(() => {
  jest.clearAllMocks();
  mockGet.mockResolvedValue({ data: history() });
});

describe("InvoiceLinePriceHistory", () => {
  it("renders nothing without a customer, without a product, or while the line is locked", () => {
    const cases = [
      { customer: null, item: CASE_LINE, locked: false },
      { customer: CUSTOMER, item: { ...CASE_LINE, productId: undefined }, locked: false },
      { customer: CUSTOMER, item: CASE_LINE, locked: true },
    ];
    for (const c of cases) {
      const { unmount } = renderWithProviders(
        <InvoiceLinePriceHistory {...c} summary={ready(SUMMARY)} onUsePrice={onUse} />,
      );
      expect(screen.queryByRole("button")).not.toBeInTheDocument();
      expect(screen.queryByText(/previous sales/)).not.toBeInTheDocument();
      unmount();
    }
  });

  it("otherwise shows the button and the chips with the line's hints", () => {
    renderWithProviders(
      <InvoiceLinePriceHistory
        customer={CUSTOMER}
        item={CASE_LINE}
        locked={false}
        summary={ready(SUMMARY)}
        onUsePrice={onUse}
      />,
    );
    expect(screen.getByRole("button", { name: "Price history" })).toBeEnabled();
    expect(screen.getByRole("button", { name: /^Use last price \$18\.75 from/ })).toBeVisible();
  });

  it("a piece row is not offered to a boxed line", () => {
    const piece: PriceSummaryResponse = {
      "prod-1": {
        ...SUMMARY["prod-1"],
        last3: [
          {
            date: "2026-09-26T12:00:00.000Z",
            unitPrice: 2,
            unitLabel: "Each",
            unitsPerBox: null,
            salePack: 1,
          },
        ],
      },
    };
    renderWithProviders(
      <InvoiceLinePriceHistory
        customer={CUSTOMER}
        item={CASE_LINE}
        locked={false}
        summary={ready(piece)}
        onUsePrice={onUse}
      />,
    );
    expect(screen.queryByRole("button", { name: /Use last price/ })).not.toBeInTheDocument();
  });

  it("Rev05-4: every chip carries its unit basis and its date", () => {
    renderWithProviders(
      <InvoiceLinePriceHistory
        customer={CUSTOMER}
        item={CASE_LINE}
        locked={false}
        summary={ready(SUMMARY)}
        onUsePrice={onUse}
      />,
    );
    const chip = screen.getByRole("button", { name: /^Use last price \$18\.75 from/ });
    expect(chip.textContent).toMatch(/\$18\.75/);
    expect(chip.textContent).toMatch(/case/i);
    expect(chip.textContent).toMatch(/Sep 26/);
  });

  it("a tap hands the key and the price to onUsePrice and nothing else", async () => {
    const user = userEvent.setup();
    renderWithProviders(
      <InvoiceLinePriceHistory
        customer={CUSTOMER}
        item={CASE_LINE}
        locked={false}
        summary={ready(SUMMARY)}
        onUsePrice={onUse}
      />,
    );
    expect(onUse).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: /^Use last price \$18\.75 from/ }));
    expect(onUse).toHaveBeenCalledTimes(1);
    expect(onUse).toHaveBeenCalledWith("k1", 18.75);
  });

  it("Rev05-1: a loaded summary with no sales to this customer says so, and shows no price", () => {
    renderWithProviders(
      <InvoiceLinePriceHistory
        customer={CUSTOMER}
        item={CASE_LINE}
        locked={false}
        summary={ready({})}
        onUsePrice={onUse}
      />,
    );
    expect(screen.getByText("No previous sales to this customer")).toBeVisible();
    expect(screen.queryByRole("button", { name: /Use last price/ })).not.toBeInTheDocument();
  });

  it("Rev05-1: while loading, on a failed read, or on another customer's placeholder it does not claim 'no sales'", () => {
    const states = [
      { data: undefined, isSuccess: false, isPlaceholderData: false },
      { data: {}, isSuccess: true, isPlaceholderData: true },
    ];
    for (const s of states) {
      const { unmount } = renderWithProviders(
        <InvoiceLinePriceHistory
          customer={CUSTOMER}
          item={CASE_LINE}
          locked={false}
          summary={s}
          onUsePrice={onUse}
        />,
      );
      expect(screen.queryByText("No previous sales to this customer")).not.toBeInTheDocument();
      unmount();
    }
  });

  it("T8: Alt+H from the Unit price input opens the panel, and Use this price returns focus to it", async () => {
    const user = userEvent.setup();
    renderWithProviders(
      <div data-testid="cell">
        <input aria-label="Unit price" />
        <InvoiceLinePriceHistory
          customer={CUSTOMER}
          item={CASE_LINE}
          locked={false}
          summary={ready(SUMMARY)}
          onUsePrice={onUse}
        />
      </div>,
    );
    // the button sits directly in the cell: no wrapper element around it
    expect(screen.getByRole("button", { name: "Price history" }).parentElement).toBe(
      screen.getByTestId("cell"),
    );
    const input = screen.getByLabelText("Unit price");
    input.focus();
    await user.keyboard("{Alt>}h{/Alt}");
    const dialog = await screen.findByRole("dialog", { name: "Price history" });
    await within(dialog).findByText("INV-1");
    await user.click(within(dialog).getByRole("button", { name: /Use this price/ }));
    expect(onUse).toHaveBeenCalledWith("k1", 18.75);
    await waitFor(() => expect(input).toHaveFocus());
  });
});
