import * as React from "react";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import InvoicesPage from "./page";

// IF-9b: the invoices list asks for the person's page size, else the business default, else 20.

let lastParams: any = {};
let lastOptions: any = {};
let mockSettings: Record<string, unknown> = {};
let mockPrefs: Record<string, string> = {};
const mockPatch = jest.fn();

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/invoices",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useInvoices: (params: any, options: any) => {
    lastParams = params;
    lastOptions = options ?? {};
    return {
      data: { data: [], meta: { total: 125, page: 1, limit: 20, totalPages: 7 } },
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
  apiClient: {
    get: (url: string) => {
      if (url === "/settings") return Promise.resolve({ data: mockSettings });
      if (url === "/users/me/preferences") return Promise.resolve({ data: mockPrefs });
      return Promise.reject(new Error("no network"));
    },
    patch: (...args: unknown[]) => {
      mockPatch(...args);
      return Promise.resolve({ data: {} });
    },
  },
}));

beforeEach(() => {
  lastParams = {};
  lastOptions = {};
  mockSettings = {};
  mockPrefs = {};
  mockPatch.mockClear();
});

async function settledLimit() {
  await waitFor(() => expect(lastOptions.enabled).not.toBe(false));
  return lastParams.limit;
}

describe("invoices list page size (IF-9b)", () => {
  it("tenant default 100 and no user preference: requests 100", async () => {
    mockSettings = { listDefaultPageSize: 100 };
    renderWithProviders(<InvoicesPage />);
    expect(await settledLimit()).toBe(100);
  });

  it("user preference 20 wins over a business default of 100", async () => {
    mockSettings = { listDefaultPageSize: 100 };
    mockPrefs = { "list.invoices.pageSize": "20" };
    renderWithProviders(<InvoicesPage />);
    expect(await settledLimit()).toBe(20);
  });

  it("guard: a tenant with no default requests 20", async () => {
    renderWithProviders(<InvoicesPage />);
    expect(await settledLimit()).toBe(20);
  });

  it("picking 50 in the kit pager asks for 50 and saves it for this screen only", async () => {
    renderWithProviders(<InvoicesPage />);
    await settledLimit();
    await userEvent.selectOptions(
      await screen.findByRole("combobox", { name: /Rows per page/ }),
      "50",
    );
    await waitFor(() => expect(lastParams.limit).toBe(50));
    expect(mockPatch).toHaveBeenCalledWith("/users/me/preferences", {
      "list.invoices.pageSize": "50",
    });
  });
});
