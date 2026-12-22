import * as React from "react";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { InvoiceBasisChooser } from "./InvoiceBasisChooser";

/** W-2585: two cards and the fee link; an invoice-first business takes no orders, so "Bill an order" is hidden. */

let mockSettings: () => Promise<unknown>;
jest.mock("@/lib/api-client", () => ({ apiClient: { get: () => mockSettings() } }));
let mockMethods: string[] = ["ROUTE", "SHIP"];
jest.mock("@/lib/fulfilment-caps", () => ({
  useFulfilmentCaps: () => ({ methods: mockMethods }),
}));

const TODAY_SENTENCE = "Add products and charges — delivered today, or billed before delivery.";
const STOCK_SENTENCE = "Add products and charges. Stock goes out when you issue it.";
const invoiceFirst = () =>
  Promise.resolve({ data: { invoiceLed: true, invoiceStartMode: "sale" } });
const card = (name: RegExp) => screen.queryByRole("button", { name });

describe("InvoiceBasisChooser (W-2585)", () => {
  beforeEach(() => {
    mockMethods = ["ROUTE", "SHIP"];
  });

  it("two cards and the fee link; Bill an order hidden for an invoice-first business", async () => {
    mockSettings = invoiceFirst;
    renderWithProviders(<InvoiceBasisChooser onPick={jest.fn()} />);
    await waitFor(() => expect(card(/^bill an order/i)).toBeNull());
    expect(card(/^new invoice/i)).toBeInTheDocument();
    expect(card(/^fee or correction \(no products\)$/i)).toBeInTheDocument();
  });

  it("everyone else gets both cards, and today's sentence", async () => {
    mockSettings = () => Promise.resolve({ data: {} });
    renderWithProviders(<InvoiceBasisChooser onPick={jest.fn()} />);
    expect(card(/^bill an order/i)).toBeInTheDocument();
    expect(card(/^new invoice/i)).toHaveTextContent(TODAY_SENTENCE);
    expect(card(/^fee or correction \(no products\)$/i)).toBeInTheDocument();
  });

  it("a failed settings read shows both cards", async () => {
    const read = jest.fn(() => Promise.reject(new Error("offline")));
    mockSettings = read;
    renderWithProviders(<InvoiceBasisChooser onPick={jest.fn()} />);
    await waitFor(() => expect(read).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 30));
    expect(card(/^bill an order/i)).toBeInTheDocument();
    expect(card(/^new invoice/i)).toHaveTextContent(TODAY_SENTENCE);
  });

  it("says when stock goes out only where the delivery question is hidden", async () => {
    mockSettings = invoiceFirst;
    mockMethods = ["PICKUP"];
    renderWithProviders(<InvoiceBasisChooser onPick={jest.fn()} />);
    expect(await screen.findByText(STOCK_SENTENCE)).toBeInTheDocument();
  });

  it("an invoice-first business that also delivers keeps today's sentence", async () => {
    mockSettings = invoiceFirst;
    renderWithProviders(<InvoiceBasisChooser onPick={jest.fn()} />);
    await waitFor(() => expect(card(/^bill an order/i)).toBeNull());
    expect(card(/^new invoice/i)).toHaveTextContent(TODAY_SENTENCE);
  });
});
