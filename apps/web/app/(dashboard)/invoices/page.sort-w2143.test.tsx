import * as React from "react";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import InvoicesPage from "./page";

// W-2143: the invoice list sorts by newest date first (then newest made), keeps the sort in the URL, and falls back to the
// person's saved sort when the URL has none.

let lastParams: any = {};
let lastOptions: any = {};
let mockQuery = "";
let mockPrefs: Record<string, string> = {};
const mockPatch = jest.fn();
const mockReplace = jest.fn();

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: (...a: unknown[]) => mockReplace(...a) }),
  usePathname: () => "/invoices",
  useSearchParams: () => new URLSearchParams(mockQuery),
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
      if (url === "/settings") return Promise.resolve({ data: {} });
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
  mockQuery = "?page=3";
  mockPrefs = {};
  mockPatch.mockClear();
  mockReplace.mockClear();
});

async function settled() {
  await waitFor(() => expect(lastOptions.enabled).not.toBe(false));
  return lastParams;
}

describe("invoice list sort (W-2143)", () => {
  it("no URL sort and no saved sort: newest date first (then newest made)", async () => {
    mockQuery = "";
    renderWithProviders(<InvoicesPage />);
    const p = await settled();
    expect([p.sortBy, p.sortOrder]).toEqual(["issueDate", "desc"]);
  });

  it("no URL sort, a saved sort: the saved sort", async () => {
    mockQuery = "";
    mockPrefs = { "list.invoices.sort": "dueDate:asc" };
    renderWithProviders(<InvoicesPage />);
    await waitFor(() => expect(lastParams.sortBy).toBe("dueDate"));
    expect(lastParams.sortOrder).toBe("asc");
  });

  it("a bad saved sort is ignored", async () => {
    mockQuery = "";
    mockPrefs = { "list.invoices.sort": "foo:bar" };
    renderWithProviders(<InvoicesPage />);
    const p = await settled();
    expect([p.sortBy, p.sortOrder]).toEqual(["issueDate", "desc"]);
  });

  it("a URL sort wins over the saved one, and survives a remount", async () => {
    mockQuery = "?sort=status&dir=desc";
    mockPrefs = { "list.invoices.sort": "dueDate:asc" };
    const first = renderWithProviders(<InvoicesPage />);
    const p = await settled();
    expect([p.sortBy, p.sortOrder]).toEqual(["status", "desc"]);
    first.unmount();
    renderWithProviders(<InvoicesPage />);
    await waitFor(() => expect(lastParams.sortBy).toBe("status"));
  });

  it("clicking a header writes the URL, drops the page, saves the sort, and marks the header", async () => {
    renderWithProviders(<InvoicesPage />);
    await settled();
    const head = (await screen.findAllByRole("columnheader", { name: /Due Date/ }))[0];
    await userEvent.click(head);
    await waitFor(() => expect(mockReplace).toHaveBeenCalled());
    const url = String(mockReplace.mock.calls.at(-1)?.[0]);
    expect(url).toContain("sort=dueDate");
    expect(url).toContain("dir=asc");
    expect(url).not.toContain("page=");
    expect(mockPatch).toHaveBeenCalledWith("/users/me/preferences", {
      "list.invoices.sort": "dueDate:asc",
    });
  });

  it("aria-sort is on the active header only", async () => {
    mockQuery = "?sort=dueDate&dir=asc";
    renderWithProviders(<InvoicesPage />);
    await settled();
    const heads = await screen.findAllByRole("columnheader");
    const marked = heads.filter((h) => h.getAttribute("aria-sort"));
    expect(marked).toHaveLength(1);
    expect(marked[0]).toHaveTextContent(/Due Date/);
    expect(marked[0]).toHaveAttribute("aria-sort", "ascending");
  });
});
