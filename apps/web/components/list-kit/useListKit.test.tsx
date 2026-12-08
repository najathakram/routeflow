import * as React from "react";
import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import type { ColumnDef } from "@tanstack/react-table";
import { ListTable } from "./ListTable";
import { useListKit, useMemoryColumnStore, type ListKitColumn, type ListSort } from "./useListKit";

// SA-1300: the kit's list state. Sort lives in the URL; only columns with a server sort key sort;
// the column store is read tolerantly and a not-hideable column never hides.

const replace = jest.fn((url: string) => window.history.replaceState(null, "", url));
jest.mock("next/navigation", () => ({
  usePathname: () => "/credit-notes",
  useSearchParams: () => new URLSearchParams(window.location.search),
  useRouter: () => ({ replace }),
}));

// useSearchParams reads the live location, so a rerender after a write sees it.
const query = () => new URLSearchParams(window.location.search);

const COLUMNS: readonly ListKitColumn[] = [
  { id: "number", label: "Credit note", hideable: false, sortKey: "creditNoteNumber" },
  { id: "customer", label: "Customer", hideable: true },
  { id: "amount", label: "Amount", hideable: true, sortKey: "amount" },
];
const DEFAULT_SORT = { key: "createdAt", dir: "desc" } as const;

function useHarness(initialHidden: string[] = []) {
  const store = useMemoryColumnStore(initialHidden);
  return useListKit({ columns: COLUMNS, store, defaultSort: DEFAULT_SORT });
}

beforeEach(() => {
  replace.mockClear();
  window.history.replaceState(null, "", "/credit-notes");
});

describe("useListKit columns", () => {
  it("starts with every column shown", () => {
    const { result } = renderHook(() => useHarness());
    expect(result.current.hidden).toEqual([]);
    expect(result.current.columnVisibility).toEqual({});
  });

  it("hides and shows a hideable column, and Reset restores the default", () => {
    const { result } = renderHook(() => useHarness());
    act(() => result.current.toggleColumn("customer"));
    expect(result.current.columnVisibility).toEqual({ customer: false });
    act(() => result.current.toggleColumn("amount"));
    expect(result.current.hidden).toEqual(["customer", "amount"]);
    act(() => result.current.toggleColumn("customer"));
    expect(result.current.hidden).toEqual(["amount"]);
    act(() => result.current.resetColumns());
    expect(result.current.hidden).toEqual([]);
  });

  it("never hides the record number, from a toggle or from a stored value", () => {
    const { result } = renderHook(() => useHarness(["number", "gone", "customer"]));
    expect(result.current.hidden).toEqual(["customer"]);
    act(() => result.current.toggleColumn("number"));
    expect(result.current.hidden).toEqual(["customer"]);
  });
});

describe("useListKit sort", () => {
  it("the default order shows no arrow when its key belongs to no column", () => {
    const { result } = renderHook(() => useHarness());
    expect(result.current.sort).toEqual(DEFAULT_SORT);
    expect(result.current.sorting).toEqual([]);
  });

  it("a header with a sort key writes the server key to the URL", () => {
    const { result, rerender } = renderHook(() => useHarness());
    act(() => result.current.onSortingChange([{ id: "amount", desc: false }]));
    expect(query().get("sort")).toBe("amount");
    expect(query().get("dir")).toBe("asc");
    rerender();
    expect(result.current.sort).toEqual({ key: "amount", dir: "asc" });
    expect(result.current.sorting).toEqual([{ id: "amount", desc: false }]);
  });

  it("a column with no sort key cannot sort (K11)", () => {
    const { result } = renderHook(() => useHarness());
    act(() => result.current.onSortingChange([{ id: "customer", desc: false }]));
    expect(query().get("sort")).toBeNull();
    expect(result.current.sort).toEqual(DEFAULT_SORT);
  });

  it("a sort key in the URL that the list does not allow loads the default with no arrow", () => {
    window.history.replaceState(null, "", "/credit-notes?sort=openBalance&dir=asc");
    const { result } = renderHook(() => useHarness());
    expect(result.current.sort).toEqual(DEFAULT_SORT);
    expect(result.current.sorting).toEqual([]);
  });

  it("clearing the sort goes back to the default order", () => {
    window.history.replaceState(null, "", "/credit-notes?sort=amount&dir=desc");
    const { result, rerender } = renderHook(() => useHarness());
    act(() => result.current.onSortingChange([]));
    rerender();
    expect(query().get("sort")).toBeNull();
    expect(result.current.sort).toEqual(DEFAULT_SORT);
  });

  it("a new order goes back to page 1, because the server sorts the whole list", () => {
    window.history.replaceState(null, "", "/credit-notes?page=3");
    const { result, rerender } = renderHook(() => useHarness());
    expect(result.current.page).toBe(3);
    act(() => result.current.onSortingChange([{ id: "amount", desc: true }]));
    rerender();
    expect(replace).toHaveBeenLastCalledWith("/credit-notes?sort=amount&dir=desc", {
      scroll: false,
    });
  });

  it("a new search goes back to page 1, because the server searches the whole list", () => {
    jest.useFakeTimers();
    try {
      window.history.replaceState(null, "", "/credit-notes?page=3");
      const { result, rerender } = renderHook(() => useHarness());
      expect(result.current.page).toBe(3);
      act(() => result.current.setSearch("acme"));
      // The search reaches the URL once the typing settles. Two layers drop the page: the search
      // hook's own write and the kit's reset. This pin goes red only with both gone.
      act(() => {
        jest.advanceTimersByTime(300);
      });
      rerender();
      expect(query().get("search")).toBe("acme");
      expect(query().get("page")).toBeNull();
      expect(result.current.page).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("useListKit sort writes", () => {
  it("one URL write per sort change: the new order and page 1 go out together", () => {
    window.history.replaceState(null, "", "/credit-notes?page=3");
    const spy = jest.spyOn(window.history, "replaceState");
    const { result, rerender } = renderHook(() => useHarness());
    act(() => result.current.onSortingChange([{ id: "amount", desc: true }]));
    rerender();
    // The mocked router.replace is the only writer: one call, one history write.
    expect(replace).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(window.location.search).toBe("?sort=amount&dir=desc");
    spy.mockRestore();
  });

  it("with the screen's filter writer, a sort is one write through it, and it resets the page", () => {
    const write = jest.fn();
    const { result } = renderHook(() =>
      useListKit({
        columns: COLUMNS,
        store: { value: undefined, save: jest.fn() },
        defaultSort: DEFAULT_SORT,
        write,
      }),
    );
    act(() => result.current.onSortingChange([{ id: "amount", desc: false }]));
    expect(write).toHaveBeenCalledTimes(1);
    const params = new URLSearchParams("page=3&status=OPEN");
    write.mock.calls[0][0](params);
    expect(params.toString()).toBe("page=3&status=OPEN&sort=amount&dir=asc");
    // No keepPage: the screen's writer drops `page` in that same write.
    expect(write.mock.calls[0][1]?.keepPage).toBeFalsy();
    expect(replace).not.toHaveBeenCalled();
  });
});

// R-583 M1: a header click on the column that holds the default order must reverse it. TanStack
// clears the sort on the step after the column's second direction; the kit read that clear as
// "back to the default", which is the order already shown, so the header could never reverse it.
type Row = { number: string; amount: number };
const ROWS: Row[] = [
  { number: "CN-2", amount: 5 },
  { number: "CN-1", amount: 9 },
];
const TABLE_COLUMNS: ColumnDef<Row, unknown>[] = [
  // A text column: TanStack sorts it ascending first, so from the default (descending) its next
  // step is the clear.
  { id: "number", accessorKey: "number", header: "Credit note" },
  { id: "amount", accessorKey: "amount", header: "Amount" },
];

function KitTable({ defaultSort }: { defaultSort: ListSort }) {
  const store = useMemoryColumnStore();
  const kit = useListKit({ columns: COLUMNS, store, defaultSort });
  return <ListTable data={ROWS} columns={TABLE_COLUMNS} kitColumns={COLUMNS} kit={kit} />;
}

// A fresh element each time, so a rerender re-reads the URL (the mocked search params do not
// re-render on their own).
const ui = () => <KitTable defaultSort={{ key: "creditNoteNumber", dir: "desc" }} />;

describe("useListKit header clicks on the default column (R-583 M1)", () => {
  it("reverses the default order, then turns it back", () => {
    const { rerender } = render(ui());
    const header = () => screen.getByRole("columnheader", { name: /Credit note/ });
    expect(header()).toHaveAttribute("aria-sort", "descending");
    fireEvent.click(header());
    rerender(ui());
    expect(query().get("sort")).toBe("creditNoteNumber");
    expect(query().get("dir")).toBe("asc");
    expect(header()).toHaveAttribute("aria-sort", "ascending");
    fireEvent.click(header());
    rerender(ui());
    expect(query().get("sort")).toBeNull();
    expect(header()).toHaveAttribute("aria-sort", "descending");
  });

  it("a clear on another column still goes back to the default order", () => {
    window.history.replaceState(null, "", "/credit-notes?sort=amount&dir=asc");
    const { rerender } = render(ui());
    // Amount sorts descending first, so from ascending its next step is the clear.
    fireEvent.click(screen.getByRole("columnheader", { name: /Amount/ }));
    rerender(ui());
    expect(query().get("sort")).toBeNull();
    expect(screen.getByRole("columnheader", { name: /Credit note/ })).toHaveAttribute(
      "aria-sort",
      "descending",
    );
  });

  it("reverses an ascending default on a number column too, then turns it back", () => {
    // The other shape of default: ascending, on a number column.
    const asc = () => <KitTable defaultSort={{ key: "amount", dir: "asc" }} />;
    const { rerender } = render(asc());
    const header = () => screen.getByRole("columnheader", { name: /Amount/ });
    expect(header()).toHaveAttribute("aria-sort", "ascending");
    fireEvent.click(header());
    rerender(asc());
    expect(query().get("sort")).toBe("amount");
    expect(query().get("dir")).toBe("desc");
    expect(header()).toHaveAttribute("aria-sort", "descending");
    fireEvent.click(header());
    rerender(asc());
    expect(query().get("sort")).toBeNull();
    expect(header()).toHaveAttribute("aria-sort", "ascending");
  });
});

describe("useListKit search and page", () => {
  it("a search typed from page 2 never asks for the new search on page 2 (no false empty list)", () => {
    jest.useFakeTimers();
    try {
      window.history.replaceState(null, "", "/credit-notes?search=a&page=2");
      const seen: Array<{ search: string; page: number }> = [];
      const { result } = renderHook(() => {
        const kit = useHarness();
        seen.push({ search: kit.debouncedSearch, page: kit.page });
        return kit;
      });
      expect(result.current.page).toBe(2);
      act(() => result.current.setSearch("b"));
      act(() => {
        jest.advanceTimersByTime(300);
      });
      expect(seen.filter((r) => r.search === "b" && r.page !== 1)).toEqual([]);
      expect(result.current.page).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });
});
