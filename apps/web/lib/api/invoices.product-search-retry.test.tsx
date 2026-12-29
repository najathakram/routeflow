import * as React from "react";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import { useInvoices } from "./invoices";

jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn() } }));
const get = apiClient.get as jest.Mock;
const refused = (status: number) => ({ response: { status } });

const read = (params: Parameters<typeof useInvoices>[0]) => {
  const client = createTestQueryClient();
  return renderHook(() => useInvoices(params), {
    wrapper: ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  }).result;
};
beforeEach(() => get.mockReset());

/** W-3532: an API rolled back on its own answers 400 to `searchProducts`; the search must still work. */
describe("useInvoices: an API that doesn't know the product search", () => {
  it("a 400 to the flag: asks once more without it and shows the rows", async () => {
    const page = { data: [{ id: "i1" }], meta: { total: 1 } };
    get.mockRejectedValueOnce(refused(400)).mockResolvedValueOnce({ data: page });
    const result = read({ search: "mint", searchProducts: true, page: 2 });
    await waitFor(() => expect(result.current.data).toEqual(page));
    expect(get.mock.calls.map(([, { params }]) => params)).toEqual([
      { search: "mint", searchProducts: true, page: 2 },
      { search: "mint", searchProducts: undefined, page: 2 },
    ]);
  });

  it("W-3656: an API without `withSold` still lists, and still searches products", async () => {
    const page = { data: [{ id: "i1" }], meta: { total: 1 } };
    get.mockRejectedValueOnce(refused(400)).mockResolvedValueOnce({ data: page });
    const result = read({ search: "mint", searchProducts: true, withSold: true });
    await waitFor(() => expect(result.current.data).toEqual(page));
    expect(
      get.mock.calls.map(([, { params }]) => [params.withSold, params.searchProducts]),
    ).toEqual([
      [true, true],
      [undefined, true],
    ]);
  });

  it.each([
    ["a 400 without the flag", 400, { search: "mint" }],
    ["another error with the flag", 500, { search: "mint", searchProducts: true }],
  ])("%s: fails as before, asked once", async (_name, status, params) => {
    get.mockRejectedValue(refused(status));
    const result = read(params);
    await waitFor(() => expect(result.current.error).toEqual(refused(status)));
    expect(get).toHaveBeenCalledTimes(1);
  });
});
