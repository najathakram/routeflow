import * as React from "react";
import { focusManager, QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useInvoicesSold } from "./invoices-sold";

/** W-3656: what the invoices of a list sold: after the list, one group of 20 after the other, never beside it. */
type Asked = {
  ids?: string[];
  signal?: AbortSignal;
  answer: (ok?: boolean, count?: number) => void;
};
const mockSold: Asked[] = [];
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (_url: string, { params, signal }: { params: { ids: string }; signal: AbortSignal }) =>
      new Promise((resolve, reject) => {
        const ids = params.ids.split(",");
        const answer = (ok = true, count = 3) => {
          const sold = [{ name: "Acme Bolt", headline: `${count} pcs` }];
          return ok ? resolve({ data: ids.map((id) => ({ id, sold })) }) : reject(new Error());
        };
        mockSold.push({ ids, signal, answer });
      }),
  },
}));
const lists: Asked[] = [];
const show = (size: number, on = true) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const rows = (page: number) =>
    Array.from({ length: size }, (_, i) => ({ id: `inv-${page * 100 + i + 1}` }));
  const hook = renderHook(
    (page: number) => {
      const list = useQuery({
        queryKey: ["invoices", page],
        queryFn: () =>
          new Promise<{ data: { id: string }[] }>((resolve) => {
            lists.push({ answer: () => resolve({ data: rows(page) }) });
          }),
      });
      return useInvoicesSold(list, on);
    },
    { initialProps: 0, wrapper },
  );
  const count = (id: string) => {
    const sold = hook.result.current(id);
    return sold ? sold[0]!.headline : sold;
  };
  return { ...hook, client, count };
};
const asked = (n: number) => waitFor(() => expect(mockSold).toHaveLength(n));
const settle = () => act(() => new Promise<void>((done) => void setTimeout(done, 20)));
beforeEach(() => void (mockSold.length = lists.length = 0));

it("45 invoices: after the list, one group after the other; a failed one alone says so", async () => {
  const { count } = show(45);
  await settle();
  expect(mockSold).toHaveLength(0);
  act(() => lists[0]!.answer());
  await asked(1);
  await settle();
  expect(mockSold.map(({ ids }) => ids!.length)).toEqual([20]);
  expect(count("inv-1")).toBeUndefined();
  act(() => mockSold[0]!.answer());
  await asked(2);
  expect([count("inv-20"), count("inv-21")]).toEqual(["3 pcs", undefined]);
  act(() => mockSold[1]!.answer(false));
  await asked(3);
  expect([count("inv-1"), count("inv-21"), count("inv-41")]).toEqual(["3 pcs", null, undefined]);
  act(() => mockSold[2]!.answer());
  await waitFor(() => expect(count("inv-41")).toBe("3 pcs"));
});

it("a refresh after a save: nothing is asked before the list has answered; the old cells stay", async () => {
  const { client, count } = show(40);
  await settle();
  act(() => lists[0]!.answer());
  await asked(1);
  act(() => mockSold[0]!.answer());
  await asked(2);
  act(() => void client.invalidateQueries({ queryKey: ["invoices"] }));
  await waitFor(() => expect(lists).toHaveLength(2));
  act(() => mockSold[1]!.answer());
  await settle();
  expect(mockSold).toHaveLength(2);
  expect([count("inv-1"), count("inv-21")]).toEqual(["3 pcs", "3 pcs"]);
  act(() => lists[1]!.answer());
  await asked(3);
  await settle();
  expect(mockSold).toHaveLength(3);
  expect(count("inv-1")).toBe("3 pcs");
  act(() => mockSold[2]!.answer(true, 5));
  await waitFor(() => expect(count("inv-1")).toBe("5 pcs"));
});

it("back on the tab: the list alone is asked, the groups after it", async () => {
  const { count } = show(20);
  await settle();
  act(() => lists[0]!.answer());
  await asked(1);
  act(() => mockSold[0]!.answer());
  await waitFor(() => expect(count("inv-1")).toBe("3 pcs"));
  act(() => focusManager.setFocused(false));
  act(() => focusManager.setFocused(true));
  await waitFor(() => expect(lists).toHaveLength(2));
  await settle();
  expect(mockSold).toHaveLength(1);
  act(() => lists[1]!.answer());
  await asked(2);
  act(() => focusManager.setFocused(undefined));
});

it("the next page: the old page's request is dropped and its late answer not shown", async () => {
  const { rerender, count } = show(20);
  await settle();
  act(() => lists[0]!.answer());
  await asked(1);
  rerender(1);
  await waitFor(() => expect(lists).toHaveLength(2));
  expect(mockSold[0]!.signal!.aborted).toBe(true);
  act(() => mockSold[0]!.answer());
  act(() => lists[1]!.answer());
  await asked(2);
  expect(count("inv-101")).toBeUndefined();
  act(() => mockSold[1]!.answer());
  await waitFor(() => expect(count("inv-101")).toBe("3 pcs"));
});

it("the column is off: no request", async () => {
  show(20, false);
  await settle();
  act(() => lists[0]!.answer());
  await settle();
  expect(mockSold).toEqual([]);
});
