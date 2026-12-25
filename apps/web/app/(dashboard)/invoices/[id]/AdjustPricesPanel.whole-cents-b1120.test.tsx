/**
 * B1120: the Adjust prices panel took whatever number was typed (`parseFloat`) and sent it, so 8.355 reached
 * the API, was stored as 8.36, and the line total was computed from the raw 8.355 (6 x $8.36 = $50.13).
 * The API now refuses a 3rd decimal (400); the panel stops it first, in the field, instead of at a toast:
 * a sub-cent price marks THAT line invalid (inline, with the nearest whole-cent price), Apply is disabled
 * until every line is whole cents, and nothing is sent. A whole-cent price is sent exactly as typed.
 */
import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AdjustPricesPanel } from "./AdjustPricesPanel";

const toast = jest.fn();
const post = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast, dismiss: jest.fn() }),
}));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { post: (...a: unknown[]) => post(...a) },
}));

const invoice: any = {
  id: "inv-1",
  customer: { businessName: "Acme Foods" },
  items: [
    { id: "l1", description: "Widget", qty: 6, unitPrice: 10 },
    { id: "l2", description: "Gadget", qty: 3, unitPrice: 20 },
  ],
};

function setup() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <AdjustPricesPanel invoice={invoice} onClose={jest.fn()} />
    </QueryClientProvider>,
  );
}
const inputs = () => screen.getAllByRole("spinbutton") as HTMLInputElement[];
const type = (index: number, value: string) =>
  fireEvent.change(inputs()[index], { target: { value } });
const apply = () => screen.getByRole("button", { name: /Apply price changes/ });

beforeEach(() => {
  jest.clearAllMocks();
  post.mockResolvedValue({ data: { id: "inv-1" } });
});

describe("AdjustPricesPanel: whole-cent unit prices only (B1120)", () => {
  it.each(["8.355", "17.335", "24.985", "9.995", "0.001"])(
    "%s marks the line invalid with the nearest whole-cent price, disables Apply and sends nothing",
    (typed) => {
      setup();
      type(0, typed);

      expect(inputs()[0]).toHaveAttribute("aria-invalid", "true");
      expect(screen.getByTestId("adjust-price-error-l1")).toHaveTextContent(/whole cents/i);
      expect(apply()).toBeDisabled();
      fireEvent.click(apply());
      expect(post).not.toHaveBeenCalled();
    },
  );

  it("the hint names the nearest whole-cent price (8.355 -> $8.36)", () => {
    setup();
    type(0, "8.355");
    expect(screen.getByTestId("adjust-price-error-l1")).toHaveTextContent("$8.36");
  });

  it("one bad line blocks the whole save even when the other line is fine, and clearing it unblocks", async () => {
    setup();
    type(1, "17.335");
    type(0, "9.99");
    expect(screen.queryByTestId("adjust-price-error-l1")).toBeNull();
    expect(screen.getByTestId("adjust-price-error-l2")).toBeInTheDocument();
    expect(apply()).toBeDisabled();

    type(1, "17.34");
    expect(screen.queryByTestId("adjust-price-error-l2")).toBeNull();
    expect(inputs()[1]).not.toHaveAttribute("aria-invalid", "true");
    expect(apply()).toBeEnabled();
    fireEvent.click(apply());

    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    const [url, body] = post.mock.calls[0];
    expect(url).toBe("/invoices/inv-1/price-adjustment");
    expect(body.items).toEqual([
      { itemId: "l1", newUnitPrice: 9.99 },
      { itemId: "l2", newUnitPrice: 17.34 },
    ]);
  });

  it.each([
    ["8.36", 8.36],
    ["9.99", 9.99],
    ["19.9", 19.9],
    ["0", 0], // W-2012 (W-2023): a typed 0 is sent as 0
  ])("the whole-cent entry %p is sent as %p", async (typed, sent) => {
    setup();
    type(0, typed);
    expect(inputs()[0]).not.toHaveAttribute("aria-invalid", "true");
    fireEvent.click(apply());

    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1].items[0]).toEqual({ itemId: "l1", newUnitPrice: sent });
  });

  it("blank keeps the old price: nothing is sent for it, and Apply stays off with no change", () => {
    setup();
    expect(apply()).toBeDisabled(); // W-2012: nothing changed
    type(0, "");
    expect(apply()).toBeDisabled();
  });

  it("W-2012: only the lines staff changed are sent", async () => {
    setup();
    type(1, "17.34");
    fireEvent.click(apply());
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1].items).toEqual([{ itemId: "l2", newUnitPrice: 17.34 }]);
  });

  it("W-2012 F2: a refetch under the open panel never turns an untouched line into a change", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const ui = (inv: any) => (
      <QueryClientProvider client={client}>
        <AdjustPricesPanel invoice={inv} onClose={jest.fn()} />
      </QueryClientProvider>
    );
    const { rerender } = render(ui(invoice));
    type(0, "9"); // staff edit line 1 (10 to 9)
    // the invoice refetches: line 2 (untouched, opened at 20.00) now stores 25; line 1 also moved to 11
    rerender(
      ui({
        ...invoice,
        items: [
          { ...invoice.items[0], unitPrice: 11 },
          { ...invoice.items[1], unitPrice: 25 },
        ],
      }),
    );
    fireEvent.click(apply());
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    // only the edited line, at the value staff typed, even though its stored price moved
    expect(post.mock.calls[0][1].items).toEqual([{ itemId: "l1", newUnitPrice: 9 }]);
  });

  it("W-2012: with nothing typed, a refetch does not turn Apply on, and the line says why (tied to the button)", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const ui = (inv: any) => (
      <QueryClientProvider client={client}>
        <AdjustPricesPanel invoice={inv} onClose={jest.fn()} />
      </QueryClientProvider>
    );
    const { rerender } = render(ui(invoice));
    rerender(ui({ ...invoice, items: [invoice.items[0], { ...invoice.items[1], unitPrice: 22 }] }));
    expect(apply()).toBeDisabled();
    expect(screen.getByText("Change a price to apply.")).toBeInTheDocument();
    expect(apply()).toHaveAttribute("aria-describedby", "adjust-apply-hint");
    type(0, "");
    expect(screen.getByText(/blank or unreadable box keeps its old price/)).toBeInTheDocument();
  });

  it("W-2012: clear one box, change another line: only the other is sent", async () => {
    setup();
    type(0, "");
    type(1, "17.34");
    fireEvent.click(apply());
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1].items).toEqual([{ itemId: "l2", newUnitPrice: 17.34 }]);
  });
});
