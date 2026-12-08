import * as React from "react";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useInvoiceCc } from "./invoice-cc";

/** IF-8b R-2042 C1: a blip on the CC read is retried before it blocks a send; a read that keeps failing ends in an error. */
const get = jest.fn();
jest.mock("../api-client", () => ({ apiClient: { get: (...a: unknown[]) => get(...a) } }));

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
);

beforeEach(() => get.mockReset());

describe("useInvoiceCc", () => {
  it("a read that fails once and then succeeds ends with the list and no error", async () => {
    get
      .mockRejectedValueOnce(new Error("blip"))
      .mockResolvedValueOnce({ data: { invoiceCcRecipients: ["owner@shop.test"] } });
    const { result } = renderHook(() => useInvoiceCc(), { wrapper });
    await waitFor(() => expect(result.current.data?.recipients).toEqual(["owner@shop.test"]), {
      timeout: 4000,
    });
    expect(result.current.isError).toBe(false);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("a read that keeps failing ends in an error with no list", async () => {
    get.mockRejectedValue(new Error("down"));
    const { result } = renderHook(() => useInvoiceCc(), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true), { timeout: 6000 });
    expect(result.current.data).toBeUndefined();
    expect(get).toHaveBeenCalledTimes(3);
  });
});
