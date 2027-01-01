import * as React from "react";
import userEvent from "@testing-library/user-event";
import {
  createTestQueryClient,
  renderWithProviders,
  screen,
  waitFor,
  within,
} from "@/test-utils/render";
import type { PriceHistoryResponse, PriceSummaryResponse } from "@/lib/api/price-history";
import { calendarDayInZone } from "@/lib/calendar-date";
import { InvoiceLineAids, formatLastDay } from "./InvoiceLineAids";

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
  // the sales here are dated 2026 and the chip leaves the year out only for this year: fake the date alone
  jest.useFakeTimers({
    now: new Date("2026-12-15T12:00:00Z"),
    doNotFake: [
      "nextTick",
      "queueMicrotask",
      "setImmediate",
      "clearImmediate",
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "requestAnimationFrame",
      "cancelAnimationFrame",
      "performance",
    ],
  });
  jest.clearAllMocks();
  mockGet.mockResolvedValue({ data: history() });
});

afterEach(() => {
  jest.useRealTimers();
});

describe("InvoiceLineAids", () => {
  it("renders nothing without a customer, without a product, or while the line is locked", () => {
    const cases = [
      { customer: null, item: CASE_LINE, locked: false },
      { customer: CUSTOMER, item: { ...CASE_LINE, productId: undefined }, locked: false },
      { customer: CUSTOMER, item: CASE_LINE, locked: true },
    ];
    for (const c of cases) {
      const { unmount } = renderWithProviders(
        <InvoiceLineAids {...c} summary={ready(SUMMARY)} onUsePrice={onUse} />,
      );
      expect(screen.queryByRole("button")).not.toBeInTheDocument();
      expect(screen.queryByText(/previous sales/)).not.toBeInTheDocument();
      unmount();
    }
  });

  it("W-1887: with the Avg cost column off (below 2xl) the same figure shows as a quiet line, 2xl-hidden", () => {
    renderWithProviders(
      <InvoiceLineAids
        customer={CUSTOMER}
        item={CASE_LINE}
        locked={false}
        summary={ready(SUMMARY)}
        onUsePrice={onUse}
        avgCost={{ value: 4.5 }}
      />,
    );
    const line = screen.getByTestId("avg-cost-line");
    expect(line).toHaveTextContent("Avg cost $54.00 / box");
    expect(line.className).toContain("2xl:hidden");
    expect(line.className).toContain("md:block");
  });

  it.each([
    ["no customer yet", { customer: null, locked: false }],
    ["a locked line", { customer: CUSTOMER, locked: true }],
  ])("W-1887: the Avg cost line still shows with %s", (_n, c) => {
    renderWithProviders(
      <InvoiceLineAids
        {...c}
        item={CASE_LINE}
        summary={ready(SUMMARY)}
        onUsePrice={onUse}
        avgCost={{ value: 4.5 }}
      />,
    );
    expect(screen.getByTestId("avg-cost-line")).toHaveTextContent("Avg cost $54.00 / box");
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("W-1887: no Avg cost line unless the toggle is on", () => {
    renderWithProviders(
      <InvoiceLineAids
        customer={CUSTOMER}
        item={CASE_LINE}
        locked={false}
        summary={ready(SUMMARY)}
        onUsePrice={onUse}
      />,
    );
    expect(screen.queryByTestId("avg-cost-line")).not.toBeInTheDocument();
  });

  it("otherwise shows the button and the chips with the line's hints", () => {
    renderWithProviders(
      <InvoiceLineAids
        customer={CUSTOMER}
        item={CASE_LINE}
        locked={false}
        summary={ready(SUMMARY)}
        onUsePrice={onUse}
      />,
    );
    expect(screen.getByRole("button", { name: /^Price history/ })).toBeEnabled();
    expect(
      screen.getByRole("button", { name: "Price history: Last $18.75, Sep 26" }),
    ).toBeVisible();
    // PR-9: the older chips left the line; the popover lists them
    expect(screen.queryByRole("button", { name: /Use last price/ })).not.toBeInTheDocument();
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
      <InvoiceLineAids
        customer={CUSTOMER}
        item={CASE_LINE}
        locked={false}
        summary={ready(piece)}
        onUsePrice={onUse}
      />,
    );
    // never offered as a price: no "Last $2.00" chip text, no direct use
    expect(screen.queryByText(/\$2\.00/)).not.toBeInTheDocument();
    // but the customer HAS past sales: no "No past sales" claim, and the history stays one tap away
    expect(screen.queryByText("No past sales")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Price history/ })).toBeEnabled();
  });

  it("Rev05-4: the chip carries its price and its date, and the popover row names the unit", async () => {
    const user = userEvent.setup();
    renderWithProviders(
      <InvoiceLineAids
        customer={CUSTOMER}
        item={CASE_LINE}
        locked={false}
        summary={ready(SUMMARY)}
        onUsePrice={onUse}
      />,
    );
    const chip = screen.getByRole("button", { name: /^Price history: Last \$18\.75/ });
    expect(chip.textContent).toMatch(/\$18\.75/);
    expect(chip.textContent).toMatch(/Sep 26/);
    await user.click(chip);
    const dialog = await screen.findByRole("dialog", { name: "Price history" });
    await within(dialog).findByText("INV-1");
    expect(dialog.textContent).toMatch(/case/i);
  });

  it("a tap on the chip hands nothing over; Use this price (chip, then Use: 2 taps) hands the key and the price", async () => {
    const user = userEvent.setup();
    renderWithProviders(
      <InvoiceLineAids
        customer={CUSTOMER}
        item={CASE_LINE}
        locked={false}
        summary={ready(SUMMARY)}
        onUsePrice={onUse}
      />,
    );
    expect(onUse).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: /^Price history: Last \$18\.75/ }));
    expect(onUse).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog", { name: "Price history" });
    await within(dialog).findByText("INV-1");
    await user.click(within(dialog).getByRole("button", { name: /Use this price/ }));
    expect(onUse).toHaveBeenCalledTimes(1);
    expect(onUse).toHaveBeenCalledWith("k1", 18.75);
  });

  it("Rev05-1: a loaded summary with no sales to this customer says so, and shows no price", () => {
    renderWithProviders(
      <InvoiceLineAids
        customer={CUSTOMER}
        item={CASE_LINE}
        locked={false}
        summary={ready({})}
        onUsePrice={onUse}
      />,
    );
    expect(screen.getByText("No past sales")).toBeVisible();
    expect(screen.queryByRole("button", { name: /Use last price/ })).not.toBeInTheDocument();
  });

  it("Rev05-1: while loading, on a failed read, or on another customer's placeholder it does not claim 'no sales'", () => {
    const states = [
      { data: undefined, isSuccess: false, isPlaceholderData: false },
      { data: {}, isSuccess: true, isPlaceholderData: true },
    ];
    for (const s of states) {
      const { unmount } = renderWithProviders(
        <InvoiceLineAids
          customer={CUSTOMER}
          item={CASE_LINE}
          locked={false}
          summary={s}
          onUsePrice={onUse}
        />,
      );
      expect(screen.queryByText("No past sales")).not.toBeInTheDocument();
      unmount();
    }
  });

  it("T8: Alt+H from the Unit price input opens the panel, and Use this price returns focus to it", async () => {
    const user = userEvent.setup();
    renderWithProviders(
      <div data-testid="cell">
        <input aria-label="Unit price" />
        <InvoiceLineAids
          customer={CUSTOMER}
          item={CASE_LINE}
          locked={false}
          summary={ready(SUMMARY)}
          onUsePrice={onUse}
        />
      </div>,
    );
    // the button sits directly in the cell: no wrapper element around it
    expect(screen.getByRole("button", { name: /^Price history/ }).parentElement).toBe(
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

  it("N9: loading says 'Checking prices…' and a failed read says 'Couldn't load · Try again' in the chip slot, never 'No past sales'", async () => {
    const user = userEvent.setup();
    const refetch = jest.fn();
    const loading = renderWithProviders(
      <InvoiceLineAids
        customer={CUSTOMER}
        item={CASE_LINE}
        locked={false}
        summary={{ data: undefined, isSuccess: false, isPlaceholderData: false }}
        onUsePrice={onUse}
      />,
    );
    expect(screen.getByText("Checking prices…")).toBeVisible();
    expect(screen.getByRole("button", { name: /^Price history/ })).toBeDisabled();
    expect(screen.queryByText("No past sales")).not.toBeInTheDocument();
    loading.unmount();
    renderWithProviders(
      <InvoiceLineAids
        customer={CUSTOMER}
        item={CASE_LINE}
        locked={false}
        summary={{
          data: undefined,
          isSuccess: false,
          isPlaceholderData: false,
          isError: true,
          refetch,
        }}
        onUsePrice={onUse}
      />,
    );
    expect(screen.queryByText("Checking prices…")).not.toBeInTheDocument();
    expect(screen.queryByText("No past sales")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Couldn't load · Try again" }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it("N10: lastDay is shown from its parts, in any time zone, and a past year adds the year", () => {
    const now = new Date(2026, 11, 8);
    expect(formatLastDay("2026-09-26", now)).toBe("Sep 26");
    expect(formatLastDay("2026-01-01", now)).toBe("Jan 1");
    expect(formatLastDay("2025-12-31", now)).toBe("Dec 31, 2025");
    expect(formatLastDay("", now)).toBeNull();
    expect(formatLastDay(null, now)).toBeNull();
    expect(formatLastDay("26/09/2026", now)).toBeNull();
    expect(formatLastDay("2026-13-40", now)).toBeNull();
  });

  it("started: the chip names the day, no struck tier price, and 'Back to' hands the tier price over", async () => {
    const user = userEvent.setup();
    const onBack = jest.fn();
    renderWithProviders(
      <InvoiceLineAids
        customer={CUSTOMER}
        item={CASE_LINE}
        locked={false}
        summary={ready(SUMMARY)}
        onUsePrice={onUse}
        started={{ lastDay: "2026-09-26", tierPrice: 22.5, packWord: "case" }}
        onBackToTier={onBack}
      />,
    );
    expect(
      screen.getByRole("button", { name: /^Price history: Last price, Sep 26/ }),
    ).toBeVisible();
    const line = screen.getByTestId("price-source");
    expect(line.querySelector("s")).toBeNull();
    await user.click(within(line).getByRole("button", { name: "Back to $22.50" }));
    expect(onBack).toHaveBeenCalledWith("k1", 22.5);
  });

  it("V5: the chip reads 'Last $18.75 · Sep 26' at 14px and nothing around it clips or truncates it", () => {
    renderWithProviders(
      <InvoiceLineAids
        customer={CUSTOMER}
        item={CASE_LINE}
        locked={false}
        summary={ready(SUMMARY)}
        onUsePrice={onUse}
      />,
    );
    const chip = screen.getByRole("button", { name: /^Price history: Last \$18\.75/ });
    expect(chip.textContent).toBe("Last $18.75 · Sep 26");
    expect(chip.querySelector("span.text-sm")).not.toBeNull();
    // the chip wraps inside its own cell and never runs under the next column
    expect(chip).not.toHaveClass("whitespace-nowrap");
    expect(chip).toHaveClass("max-w-full");
    // the date is kept whole
    expect(within(chip).getByText("Sep 26")).toHaveClass("whitespace-nowrap");
    for (let el: HTMLElement | null = chip; el && el !== document.body; el = el.parentElement) {
      expect(el.className).not.toMatch(/overflow-hidden|truncate|whitespace-nowrap/);
    }
  });

  it("excludeInvoiceId reaches the history request, and is absent when not given", async () => {
    const user = userEvent.setup();
    const { unmount } = renderWithProviders(
      <InvoiceLineAids
        customer={CUSTOMER}
        item={CASE_LINE}
        locked={false}
        summary={ready(SUMMARY)}
        onUsePrice={onUse}
        excludeInvoiceId="inv-9"
      />,
    );
    await user.click(screen.getByRole("button", { name: /^Price history/ }));
    await screen.findByRole("dialog", { name: "Price history" });
    await waitFor(() => expect(mockGet).toHaveBeenCalled());
    const historyCalls = mockGet.mock.calls.filter(([u]) => /price-history/.test(String(u)));
    expect(historyCalls.length).toBeGreaterThan(0);
    for (const [, cfg] of historyCalls) {
      expect((cfg as { params: Record<string, string> }).params.excludeInvoiceId).toBe("inv-9");
    }
    unmount();
    mockGet.mockClear();
    renderWithProviders(
      <InvoiceLineAids
        customer={CUSTOMER}
        item={CASE_LINE}
        locked={false}
        summary={ready(SUMMARY)}
        onUsePrice={onUse}
      />,
    );
    await user.click(screen.getByRole("button", { name: /^Price history/ }));
    await screen.findByRole("dialog", { name: "Price history" });
    for (const [, cfg] of mockGet.mock.calls) {
      expect((cfg as { params?: Record<string, string> })?.params).not.toHaveProperty(
        "excludeInvoiceId",
      );
    }
  });

  it("a business with no zone set reads the UTC day on the chip, as the server's source line does", async () => {
    // the browser is in Chicago whatever zone the runner is in (jest's sandboxed process.env cannot move TZ), so the
    // browser-day fallback would say Sep 26
    const real = Date.prototype.toLocaleDateString;
    const spy = jest.spyOn(Date.prototype, "toLocaleDateString").mockImplementation(function (
      this: Date,
      l?: Intl.LocalesArgument,
      o?: Intl.DateTimeFormatOptions,
    ) {
      return real.call(this, l, { ...o, timeZone: "America/Chicago" });
    });
    try {
      const year = new Date().getFullYear();
      const sale = `${year}-09-27T00:30:00.000Z`;
      const queryClient = createTestQueryClient();
      queryClient.setQueryData(["settings"], { timezone: null });
      const summary = {
        "prod-1": {
          last3: [
            { date: sale, unitPrice: 18.75, unitLabel: "Case", unitsPerBox: 12, salePack: 12 },
          ],
          low: 18.75,
          high: 18.75,
        },
      } as unknown as PriceSummaryResponse;
      renderWithProviders(
        <InvoiceLineAids
          customer={CUSTOMER}
          item={CASE_LINE}
          locked={false}
          summary={ready(summary)}
          onUsePrice={onUse}
        />,
        { queryClient },
      );
      const chip = await screen.findByRole("button", { name: /^Price history: Last \$18\.75/ });
      expect(chip.textContent).toMatch(/Sep 27$/);
    } finally {
      spy.mockRestore();
    }
  });

  it.each(["America/Chicago", "Pacific/Kiritimati"])(
    "a date-only issueDate keeps its calendar day on the chip in a %s browser, as the source line does",
    async (browserZone) => {
      const real = Date.prototype.toLocaleDateString;
      const spy = jest.spyOn(Date.prototype, "toLocaleDateString").mockImplementation(function (
        this: Date,
        l?: Intl.LocalesArgument,
        o?: Intl.DateTimeFormatOptions,
      ) {
        return real.call(this, l, { ...o, timeZone: browserZone });
      });
      try {
        const year = new Date().getFullYear();
        const queryClient = createTestQueryClient();
        queryClient.setQueryData(["settings"], { timezone: "America/New_York" });
        const summary = {
          "prod-1": {
            last3: [
              {
                date: `${year}-12-08T00:00:00.000Z`,
                unitPrice: 18.75,
                unitLabel: "Case",
                unitsPerBox: 12,
                salePack: 12,
              },
            ],
            low: 18.75,
            high: 18.75,
          },
        } as unknown as PriceSummaryResponse;
        renderWithProviders(
          <InvoiceLineAids
            customer={CUSTOMER}
            item={CASE_LINE}
            locked={false}
            summary={ready(summary)}
            onUsePrice={onUse}
          />,
          { queryClient },
        );
        const chip = await screen.findByRole("button", { name: /^Price history: Last \$18\.75/ });
        expect(chip.textContent).toMatch(/Dec 8$/);
      } finally {
        spy.mockRestore();
      }
    },
  );

  it("the chip names the same day unstarted and started, for one sale, in the business's zone", async () => {
    // a business zone whose day for this instant is NOT the browser's day, whatever zone the browser is in
    const sale = new Date(`${new Date().getFullYear()}-12-08T03:00:00.000Z`);
    const local = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const zone = ["Pacific/Kiritimati", "Pacific/Pago_Pago"].find(
      (z) => calendarDayInZone(z, sale) !== local(sale),
    )!;
    const tenantDay = calendarDayInZone(zone, sale);
    const label = formatLastDay(tenantDay)!;
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(["settings"], { timezone: zone });
    const summary: PriceSummaryResponse = {
      "prod-1": {
        last3: [
          {
            date: sale.toISOString(),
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
    const { unmount } = renderWithProviders(
      <InvoiceLineAids
        customer={CUSTOMER}
        item={CASE_LINE}
        locked={false}
        summary={ready(summary)}
        onUsePrice={onUse}
      />,
      { queryClient },
    );
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /^Price history: Last \$18\.75/ }).textContent,
      ).toMatch(new RegExp(`${label}$`)),
    );
    // started from that sale: the chip reads the server's own day, the same one
    unmount();
    renderWithProviders(
      <InvoiceLineAids
        customer={CUSTOMER}
        item={CASE_LINE}
        locked={false}
        summary={ready(summary)}
        onUsePrice={onUse}
        started={{ lastDay: tenantDay, tierPrice: 22.5, packWord: "case" }}
      />,
      { queryClient },
    );
    expect(screen.getByRole("button", { name: /^Price history: Last price/ }).textContent).toBe(
      `Last price · ${label}`,
    );
  });
});
