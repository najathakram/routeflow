import { act, renderHook } from "@testing-library/react";
import { useListKit, useMemoryColumnStore, type ListKitColumn } from "./useListKit";

// W-1993 c1: the kit's saved-view API on the memory store. Sort, search and params live in the URL;
// hidden columns and views live in the store.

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
const PARAM_KEYS = ["status", "from"] as const;

function useHarness() {
  const store = useMemoryColumnStore();
  return useListKit({ columns: COLUMNS, store, defaultSort: DEFAULT_SORT, paramKeys: PARAM_KEYS });
}
const query = () => new URLSearchParams(window.location.search);

beforeEach(() => {
  replace.mockClear();
  window.history.replaceState(null, "", "/credit-notes");
});

function setup(url: string) {
  window.history.replaceState(null, "", url);
  const hook = renderHook(() => useHarness());
  act(() => hook.result.current.toggleColumn("customer"));
  return hook;
}

describe("useListKit saved views", () => {
  it("starts with no views", () => {
    const { result } = renderHook(() => useHarness());
    expect(result.current.views).toEqual([]);
  });

  it("save captures the hidden columns, sort, search and only the screen's own params", () => {
    const { result } = setup(
      "/credit-notes?sort=amount&dir=asc&search=acme&status=OPEN&page=3&x=1",
    );
    let saved: ReturnType<typeof result.current.saveView> | undefined;
    act(() => {
      saved = result.current.saveView("  Open acme ");
    });
    expect(saved).toMatchObject({ ok: true });
    expect(result.current.views).toHaveLength(1);
    expect(result.current.views[0]).toMatchObject({
      name: "Open acme",
      hidden: ["customer"],
      sort: { key: "amount", dir: "asc" },
      search: "acme",
      params: { status: "OPEN" },
    });
  });

  it("refuses a bad name with a reason and saves nothing", () => {
    const { result } = setup("/credit-notes");
    const tries = ["", "   ", "x".repeat(41), "default", "DEFAULT"];
    const errors = tries.map((n) => {
      let r: ReturnType<typeof result.current.saveView> | undefined;
      act(() => {
        r = result.current.saveView(n);
      });
      return r;
    });
    expect(errors.map((r) => r && !r.ok && r.error)).toEqual([
      "empty",
      "empty",
      "too-long",
      "reserved",
      "reserved",
    ]);
    act(() => void result.current.saveView("Mine"));
    let dup: ReturnType<typeof result.current.saveView> | undefined;
    act(() => {
      dup = result.current.saveView("mINE");
    });
    expect(dup).toEqual({ ok: false, error: "duplicate" });
    expect(result.current.views).toHaveLength(1);
  });

  it("refuses a 21st view", () => {
    const { result } = setup("/credit-notes");
    for (let i = 0; i < 20; i += 1) act(() => void result.current.saveView(`v${i}`));
    expect(result.current.views).toHaveLength(20);
    let r: ReturnType<typeof result.current.saveView> | undefined;
    act(() => {
      r = result.current.saveView("one more");
    });
    expect(r).toEqual({ ok: false, error: "full" });
  });

  it("apply restores the columns, sort, search and params in one URL write", () => {
    const { result, rerender } = setup("/credit-notes?sort=amount&dir=asc&search=acme&status=OPEN");
    act(() => void result.current.saveView("Mine"));
    const mine = result.current.views[0];
    window.history.replaceState(null, "", "/credit-notes?page=2&from=2026-01-01&status=PAID");
    act(() => result.current.resetColumns());
    replace.mockClear();
    act(() => result.current.applyView(mine));
    rerender();
    expect(replace).toHaveBeenCalledTimes(1);
    expect(result.current.hidden).toEqual(["customer"]);
    expect(query().get("sort")).toBe("amount");
    expect(query().get("dir")).toBe("asc");
    expect(query().get("search")).toBe("acme");
    expect(query().get("status")).toBe("OPEN");
    expect(query().get("from")).toBeNull();
    expect(query().get("page")).toBeNull();
  });

  it("Default resets the columns, sort, search and params", () => {
    const { result, rerender } = setup("/credit-notes?sort=amount&dir=asc&search=acme&status=OPEN");
    act(() => result.current.applyView(null));
    rerender();
    expect(result.current.hidden).toEqual([]);
    expect(window.location.search).toBe("");
  });

  it("delete then restore gives back the same list in the same order", () => {
    const { result } = setup("/credit-notes");
    for (const n of ["A", "B", "C"]) act(() => void result.current.saveView(n));
    const before = result.current.views;
    let removed: ReturnType<typeof result.current.deleteView> = null;
    act(() => {
      removed = result.current.deleteView(before[1].id);
    });
    expect(result.current.views.map((v) => v.name)).toEqual(["A", "C"]);
    act(() => removed && result.current.restoreView(removed));
    expect(result.current.views).toEqual(before);
  });

  it("deleting an unknown id changes nothing", () => {
    const { result } = setup("/credit-notes");
    act(() => void result.current.saveView("A"));
    let removed: ReturnType<typeof result.current.deleteView> | undefined;
    act(() => {
      removed = result.current.deleteView("nope");
    });
    expect(removed).toBeNull();
    expect(result.current.views).toHaveLength(1);
  });

  it("toggling a column keeps the saved views", () => {
    const { result } = setup("/credit-notes");
    act(() => void result.current.saveView("A"));
    act(() => result.current.toggleColumn("amount"));
    expect(result.current.views.map((v) => v.name)).toEqual(["A"]);
  });
});
