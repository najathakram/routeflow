import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import * as React from "react";
import { useAllUsers } from "./users";

const mockGet = jest.fn();
jest.mock("../api-client", () => ({ apiClient: { get: (...a: unknown[]) => mockGet(...a) } }));

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    {children}
  </QueryClientProvider>
);
const page = (n: number, totalPages: number) => ({
  data: { data: [{ id: `u${n}` }], meta: { totalPages } },
});

describe("useAllUsers paging", () => {
  beforeEach(() => mockGet.mockReset());

  it("one page: one request, limit 200", async () => {
    mockGet.mockResolvedValue(page(1, 1));
    const { result } = renderHook(() => useAllUsers(), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual([{ id: "u1" }]);
    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(mockGet).toHaveBeenCalledWith("/users", { params: { page: 1, limit: 200 } });
  });

  it("totalPages 3: all three fetched and joined in order", async () => {
    mockGet.mockImplementation((_u, o: { params: { page: number } }) =>
      Promise.resolve(page(o.params.page, 3)),
    );
    const { result } = renderHook(() => useAllUsers(), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.map((u) => u.id)).toEqual(["u1", "u2", "u3"]);
    expect(mockGet).toHaveBeenCalledTimes(3);
  });

  it("totalPages 0 (no accounts): one request, no extra pages", async () => {
    mockGet.mockResolvedValue({ data: { data: [], meta: { totalPages: 0 } } });
    const { result } = renderHook(() => useAllUsers(), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual([]);
    expect(mockGet).toHaveBeenCalledTimes(1);
  });

  it("a page that fails fails the whole list (no partial picker)", async () => {
    mockGet.mockImplementation((_u, o: { params: { page: number } }) =>
      o.params.page === 2
        ? Promise.reject(new Error("boom"))
        : Promise.resolve(page(o.params.page, 3)),
    );
    const { result } = renderHook(() => useAllUsers(), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.data).toBeUndefined();
  });
});
