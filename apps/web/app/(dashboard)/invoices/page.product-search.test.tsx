import * as React from "react";
import { renderWithProviders, screen, waitFor, fireEvent } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import { downloadCsv } from "@/lib/export";
import InvoicesPage from "./page";

/** W-3532: the staff's search also looks for product words, on the page and in its CSV alike. */
const mockUseInvoices = jest.fn();
const mockGet = jest.fn();
let mockQuery = "search=mint+pod";

jest.mock("@/lib/hooks/useBusinessColumns", () => ({
  useBusinessColumns: () => ({ show: () => true, loading: false, picker: null }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/invoices",
  useSearchParams: () => new URLSearchParams(mockQuery),
}));

jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useInvoices: (...args: unknown[]) => {
    mockUseInvoices(...args);
    return {
      data: { data: [], meta: { total: 0, page: 1, limit: 20, totalPages: 1 } },
      isLoading: false,
      isError: false,
    };
  },
  useInvoiceKpiSummary: () => ({ data: undefined, isLoading: false, isError: false }),
  useDeleteInvoice: () => ({ mutate: jest.fn(), isPending: false }),
  useDownloadInvoicePdf: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/bookkeeping", () => ({
  ...jest.requireActual("@/lib/api/bookkeeping"),
  useBookkeepingSummary: () => ({ data: undefined, isLoading: false, isError: false }),
}));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { get: (...args: unknown[]) => mockGet(...args) },
}));
jest.mock("@/lib/export", () => ({
  ...jest.requireActual("@/lib/export"),
  downloadCsv: jest.fn(),
}));

const list = () => mockUseInvoices.mock.calls.at(-1)![0];

beforeEach(() => {
  (downloadCsv as jest.Mock).mockClear();
  mockQuery = "search=mint+pod";
  mockGet.mockReset().mockResolvedValue({ data: { data: [], meta: { total: 0 } } });
});
afterEach(() => seedSession(null));

describe("InvoicesPage: product search (W-3532)", () => {
  it("the list and the CSV both ask for it", async () => {
    renderWithProviders(<InvoicesPage />);
    expect(screen.getByPlaceholderText("Number, name, product")).toBe(
      screen.getByRole("searchbox", { name: "Search invoices" }),
    );
    const same = { search: "mint pod", searchProducts: true };
    expect(list()).toEqual(expect.objectContaining(same));
    fireEvent.click(screen.getByRole("button", { name: /^export$/i }));
    const csv = () => mockGet.mock.calls.find(([url]) => url === "/invoices");
    await waitFor(() => expect(csv()).toBeDefined());
    expect(csv()![1].params).toEqual(expect.objectContaining(same));
    expect([list().withSold, csv()![1].params.withSold]).toEqual([true, undefined]); // W-3656
  });

  it("an API that refuses the flag (400): the CSV is asked for once more without it", async () => {
    mockGet.mockImplementation(
      async (_url: string, config?: { params?: Record<string, unknown> }) => {
        if (config?.params?.searchProducts) throw { response: { status: 400 } };
        return { data: { data: [{ invoiceNumber: "INV-9" }], meta: { total: 1 } } };
      },
    );
    renderWithProviders(<InvoicesPage />);
    fireEvent.click(screen.getByRole("button", { name: /^export$/i }));
    await waitFor(() => expect(downloadCsv).toHaveBeenCalledTimes(1));
    expect((downloadCsv as jest.Mock).mock.calls[0][2][0][0]).toBe("INV-9");
    const asked = mockGet.mock.calls
      .filter(([url]) => url === "/invoices")
      .map(([, { params }]) => [params.search, params.searchProducts]);
    expect(asked).toEqual([
      ["mint pod", true],
      ["mint pod", undefined],
    ]);
  });

  it("no search text: the flag is not sent", () => {
    mockQuery = "";
    renderWithProviders(<InvoicesPage />);
    expect(list().searchProducts).toBeUndefined();
  });

  it("a signed-in customer: no flag, and the box doesn't promise products", () => {
    seedSession("CUSTOMER");
    renderWithProviders(<InvoicesPage />);
    expect(screen.queryByPlaceholderText(/product/)).toBeNull();
    expect(list().search).toBe("mint pod");
    expect(list().searchProducts).toBeUndefined();
  });
});
