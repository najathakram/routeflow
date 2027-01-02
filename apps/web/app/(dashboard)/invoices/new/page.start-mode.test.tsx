import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
jest.mock("@/lib/tenant-timezone", () => ({
  ...jest.requireActual("@/lib/tenant-timezone"),
  useTenantToday: () => "2026-10-26",
}));

import NewInvoicePage from "./page";

/**
 * IF-1b (decision 2026-12-01 invoice-first, PR 8): the business's start mode (GET /settings `invoiceStartMode`). In
 * `sale` mode /invoices/new opens straight on the sale form, the primary button reads "Issue invoice", and a link
 * "Bill an order / Fee or correction" keeps the other two ways in. `chooser` (the default, and any failed or
 * unknown read) keeps the chooser every business has today. Harness copied from page.sale-date-chip.test.tsx.
 */

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn() }),
}));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: { data: [] } }),
  useCustomerPrices: () => ({ data: [] }),
}));

let mockSettings: (() => Promise<unknown>) | undefined;
const mockApiGet = jest.fn((url: string) =>
  url === "/settings" && mockSettings ? mockSettings() : Promise.resolve({ data: {} }),
);
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [] } }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreateInvoice: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useUpdateInvoice: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useCreateInvoiceFromOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useInvoiceSettings: () => ({ data: undefined }),
}));
jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useCreateSale: () => ({ mutate: jest.fn(), isPending: false }),
  useUninvoicedOrders: () => ({ orders: [], isLoading: false }),
}));
jest.mock("@/lib/api/margin", () => ({
  useMarginConfig: () => ({ data: undefined }),
  floorForCategory: () => null,
}));
jest.mock("@/lib/api/tracked-categories", () => ({
  useTrackedCategories: () => ({ data: [] }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) => mockApiGet(url),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));

const chooserQuestion = () => screen.queryByText("What is this invoice for?");
const otherWaysLink = () =>
  screen.queryByRole("button", { name: "Bill an order / Fee or correction" });

describe("IF-1b: how /invoices/new starts follows the business's start mode", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSettings = undefined;
  });

  it.each(["sale", "invoices_only"])(
    "%s mode opens on the direct-sale form, with Issue invoice and the other-ways link",
    async (invoiceStartMode) => {
      mockSettings = () => Promise.resolve({ data: { invoiceStartMode } });
      renderWithProviders(<NewInvoicePage />);
      expect(await screen.findByRole("heading", { name: "New invoice" })).toBeInTheDocument();
      expect(chooserQuestion()).toBeNull();
      expect(screen.getByRole("button", { name: "Issue invoice" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /create (sale|invoice)/i })).toBeNull();
      expect(otherWaysLink()).toBeInTheDocument();
    },
  );

  it("in sale mode the link opens the chooser, and it stays open", async () => {
    mockSettings = () => Promise.resolve({ data: { invoiceStartMode: "sale" } });
    const user = userEvent.setup();
    renderWithProviders(<NewInvoicePage />);
    await user.click(
      await screen.findByRole("button", { name: "Bill an order / Fee or correction" }),
    );
    expect(await screen.findByText("What is this invoice for?")).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 50));
    expect(chooserQuestion()).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: /bill an order/i })).toBeInTheDocument();
  });

  it("chooser mode shows the chooser, as every business has it today (guard)", async () => {
    mockSettings = () => Promise.resolve({ data: { invoiceStartMode: "chooser" } });
    renderWithProviders(<NewInvoicePage />);
    expect(await screen.findByText("What is this invoice for?")).toBeInTheDocument();
    await waitFor(() => expect(mockApiGet).toHaveBeenCalledWith("/settings"));
    expect(screen.queryByRole("heading", { name: "New invoice" })).toBeNull();
  });

  it("a business that never chose, or a failed read, gets the chooser (guard)", async () => {
    mockSettings = () => Promise.reject(new Error("offline"));
    renderWithProviders(<NewInvoicePage />);
    expect(await screen.findByText("What is this invoice for?")).toBeInTheDocument();
  });

  it("a chooser-mode New sale keeps its own button and the Change link (guard)", async () => {
    mockSettings = () => Promise.resolve({ data: {} });
    const user = userEvent.setup();
    renderWithProviders(<NewInvoicePage />);
    await user.click(await screen.findByRole("button", { name: /^new invoice/i }));
    expect(screen.getByRole("button", { name: /issue invoice/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Change" })).toBeInTheDocument();
    expect(otherWaysLink()).toBeNull();
  });
});
