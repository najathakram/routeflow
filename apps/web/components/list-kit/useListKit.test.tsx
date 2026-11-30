import { act, renderHook } from "@testing-library/react";
import { useListKit, useMemoryColumnStore, type ListKitColumn } from "./useListKit";

// SA-1300: the kit's list state. Sort lives in the URL; only columns with a server sort key sort;
// the column store is read tolerantly and a not-hideable column never hides.

const replace = jest.fn((url: string) => window.history.replaceState(null, "", url));
jest.mock("next/navigation", () => ({
  usePathname: () => "/credit-notes",
  useSearchParams: () => new URLSearchParams(window.location.search),
  useRouter: () => ({ replace }),
}));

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

const query = () => new URLSearchParams(window.location.search);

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
});
