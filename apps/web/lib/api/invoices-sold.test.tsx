import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useInvoicesSold } from "./invoices-sold";

/** W-3656: what the invoices on a page sold: groups of 20 at the same time, apart from the list. */
type Waiting = { ids: string[]; answer: (ok: boolean) => void };
const mockWaiting: Waiting[] = [];
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (_url: string, { params }: { params: { ids: string } }) =>
      new Promise((resolve, reject) => {
        const ids = params.ids.split(",");
        const rows = (id: string) => [{ name: `Acme ${id}`, headline: "3 pcs" }];
        const answer = (ok: boolean) =>
          ok ? resolve({ data: ids.map((id) => ({ id, sold: rows(id) })) }) : reject(new Error());
        mockWaiting.push({ ids, answer });
      }),
  },
}));
const page = (from: number, size: number) =>
  Array.from({ length: size }, (_, i) => `inv-${from + i}`);
const show = (ids: string[]) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook((asked: string[]) => useInvoicesSold(asked), { initialProps: ids, wrapper });
};
beforeEach(() => void (mockWaiting.length = 0));

it("45 invoices: three requests at once; each group fills by itself, a failed one alone says so", async () => {
  const { result } = show(page(1, 45));
  expect(mockWaiting.map(({ ids }) => ids.length)).toEqual([20, 20, 5]);
  expect(result.current("inv-1")).toBeUndefined();
  act(() => mockWaiting[0]!.answer(true));
  await waitFor(() => expect(result.current("inv-20")?.[0]?.name).toBe("Acme inv-20"));
  expect(result.current("inv-21")).toBeUndefined();
  act(() => mockWaiting[1]!.answer(false));
  await waitFor(() => expect(result.current("inv-21")).toBeNull());
  expect(result.current("inv-1")).toHaveLength(1);
  expect(result.current("inv-41")).toBeUndefined();
});

it("the next page: a late answer for the old one is not shown", async () => {
  const { result, rerender } = show(page(1, 20));
  rerender(page(21, 20));
  act(() => mockWaiting[0]!.answer(true));
  await act(async () => {});
  expect(result.current("inv-21")).toBeUndefined();
  act(() => mockWaiting[1]!.answer(true));
  await waitFor(() => expect(result.current("inv-21")?.[0]?.name).toBe("Acme inv-21"));
});

it("no invoices to ask for (the column is off): no request", () => {
  show([]);
  expect(mockWaiting).toEqual([]);
});
