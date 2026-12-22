import { act, renderHook } from "@testing-library/react";
import {
  useListKit,
  useMemoryColumnStore,
  type ColumnStore,
  type ListKitColumn,
} from "./useListKit";
import { LIST_PREF_MAX_BYTES, LIST_VIEW_MAX_PARAMS, type ListView } from "@routeflow/types";

// W-1993 c1: the kit's saved-view API on the memory store. Sort, search and params live in the URL;
// hidden columns and views live in the store.

const replace = jest.fn((url: string) => window.history.replaceState(null, "", url));
jest.mock("next/navigation", () => ({
  usePathname: () => "/credit-notes",
  useSearchParams: () => new URLSearchParams(window.location.search),
  useRouter: () => ({ replace }),
}));

const COLUMNS: readonly ListKitColumn[] = [
  { id: "number", label: "Credit memo", hideable: false, sortKey: "creditNoteNumber" },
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

// c1b: caps and refusals. A write the server would refuse is never sent.
function nearCapValue(bytes: number) {
  const views: ListView[] = [];
  const mk = (i: number, fill: number): ListView => ({
    id: `v${i}`,
    name: `View ${i}`,
    hidden: [],
    sort: { key: "createdAt", dir: "desc" },
    search: "s".repeat(fill),
    params: { status: "p".repeat(fill), from: "p".repeat(fill) },
  });
  const size = () => JSON.stringify({ v: 1, hidden: [], views }).length;
  for (let i = 0; i < 20 && size() + 740 <= bytes; i += 1) views.push(mk(i, 200));
  const last = mk(views.length, 0);
  views.push(last);
  last.params = { status: "", from: "" };
  const fill = (set: (n: number) => void) => set(Math.max(0, Math.min(200, bytes - size())));
  fill((n) => (last.search = "s".repeat(n)));
  fill((n) => (last.params.status = "p".repeat(n)));
  fill((n) => (last.params.from = "p".repeat(n)));
  return JSON.stringify({ v: 1, hidden: [], views });
}

function fakeStore(value: unknown, extra: Partial<ColumnStore> = {}) {
  const save = jest.fn();
  const store: ColumnStore = { value, save, ...extra };
  return { store, save };
}
const kitWith = (store: ColumnStore, paramKeys: readonly string[] = PARAM_KEYS) =>
  renderHook(() => useListKit({ columns: COLUMNS, store, defaultSort: DEFAULT_SORT, paramKeys }));

describe("useListKit saved views, caps and refusals (c1b)", () => {
  it("saves at most 12 params, in the screen's key order", () => {
    const keys = Array.from({ length: 14 }, (_, i) => `p${String(i).padStart(2, "0")}`);
    window.history.replaceState(null, "", `/credit-notes?${keys.map((k) => `${k}=1`).join("&")}`);
    const { store, save } = fakeStore(undefined);
    const { result } = kitWith(store, keys);
    act(() => void result.current.saveView("Many"));
    const saved = save.mock.calls[0][1][0] as ListView;
    expect(Object.keys(saved.params)).toEqual(keys.slice(0, LIST_VIEW_MAX_PARAMS));
  });

  it("the fixture sits just under the byte cap", () => {
    const len = nearCapValue(LIST_PREF_MAX_BYTES - 4).length;
    expect(len).toBeGreaterThan(LIST_PREF_MAX_BYTES - 12);
    expect(len).toBeLessThanOrEqual(LIST_PREF_MAX_BYTES - 4);
  });

  it("a column hide that would pass the byte cap is refused, not sent", () => {
    const { store, save } = fakeStore(nearCapValue(LIST_PREF_MAX_BYTES - 4));
    const { result } = kitWith(store);
    expect(result.current.views.length).toBeGreaterThan(5);
    act(() => result.current.toggleColumn("customer"));
    expect(save).not.toHaveBeenCalled();
    expect(result.current.saveError).toBe("full");
    act(() => result.current.clearSaveError());
    expect(result.current.saveError).toBeNull();
  });

  it("a refused apply sends nothing and does not touch the URL", () => {
    window.history.replaceState(null, "", "/credit-notes?status=PAID");
    const { store, save } = fakeStore(nearCapValue(LIST_PREF_MAX_BYTES - 4));
    const { result } = kitWith(store);
    const view = {
      ...result.current.views[0],
      hidden: ["customer", "amount"],
      params: { status: "OPEN" },
    };
    replace.mockClear();
    act(() => result.current.applyView(view));
    expect(save).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    expect(query().get("status")).toBe("PAID");
    expect(result.current.saveError).toBe("full");
  });

  it("Default is tried too: it only shrinks the value, so it is sent and applied", () => {
    window.history.replaceState(null, "", "/credit-notes?status=PAID");
    const raw = JSON.parse(nearCapValue(LIST_PREF_MAX_BYTES - 4));
    const { store, save } = fakeStore(JSON.stringify({ ...raw, hidden: ["customer"] }));
    const { result } = kitWith(store);
    act(() => result.current.applyView(null));
    expect(save).toHaveBeenCalledWith([], expect.any(Array));
    expect(query().get("status")).toBeNull();
  });

  it("a restore that would not fit is refused and reported", () => {
    const { store, save } = fakeStore(nearCapValue(LIST_PREF_MAX_BYTES - 4));
    const { result } = kitWith(store);
    const big: ListView = { ...result.current.views[0], id: "extra", name: "Extra" };
    let r: ReturnType<typeof result.current.restoreView> | undefined;
    act(() => {
      r = result.current.restoreView({ view: big, index: 0 });
    });
    expect(r).toEqual({ ok: false, error: "full" });
    expect(save).not.toHaveBeenCalled();
    expect(result.current.saveError).toBe("full");
  });

  it("a delete that fits is sent and leaves no error", () => {
    const { store, save } = fakeStore(nearCapValue(LIST_PREF_MAX_BYTES - 4));
    const { result } = kitWith(store);
    const id = result.current.views[0].id;
    act(() => void result.current.deleteView(id));
    expect(save).toHaveBeenCalledTimes(1);
    expect(result.current.saveError).toBeNull();
  });

  it("shows the store's refusal as saveError and clears it through the store", () => {
    const clear = jest.fn();
    const { store } = fakeStore(undefined, { saveError: true, clearSaveError: clear });
    const { result } = kitWith(store);
    expect(result.current.saveError).toBe("failed");
    act(() => result.current.clearSaveError());
    expect(clear).toHaveBeenCalled();
  });
});

// Fix round 1: restore refuses what the writer would refuse, and says why.
function useSpyHarness(spy: jest.Mock) {
  const base = useMemoryColumnStore();
  const store: ColumnStore = {
    ...base,
    save: (h, v) => {
      spy(h, v);
      base.save(h, v);
    },
  };
  return useListKit({ columns: COLUMNS, store, defaultSort: DEFAULT_SORT, paramKeys: PARAM_KEYS });
}
const spied = () => {
  const spy = jest.fn();
  return { spy, ...renderHook(() => useSpyHarness(spy)) };
};
type Removed = ReturnType<ReturnType<typeof spied>["result"]["current"]["deleteView"]>;

describe("useListKit restore refusals (c1b fix round 1)", () => {
  it("with 20 views stored again after a delete, Undo is refused and nothing is sent", () => {
    const { result, spy } = spied();
    for (let i = 0; i < 20; i += 1) act(() => void result.current.saveView(`v${i}`));
    let removed: Removed = null;
    act(() => {
      removed = result.current.deleteView(result.current.views[5].id);
    });
    act(() => void result.current.saveView("new"));
    spy.mockClear();
    let r: ReturnType<typeof result.current.restoreView> | undefined;
    act(() => {
      r = removed ? result.current.restoreView(removed) : undefined;
    });
    expect(r).toEqual({ ok: false, error: "full" });
    expect(spy).not.toHaveBeenCalled();
    expect(result.current.views).toHaveLength(20);
  });

  it("Undo is refused when a view with the same name (any case) was saved meanwhile", () => {
    const { result, spy } = spied();
    act(() => void result.current.saveView("Open"));
    let removed: Removed = null;
    act(() => {
      removed = result.current.deleteView(result.current.views[0].id);
    });
    act(() => void result.current.saveView("OPEN"));
    spy.mockClear();
    let r: ReturnType<typeof result.current.restoreView> | undefined;
    act(() => {
      r = removed ? result.current.restoreView(removed) : undefined;
    });
    expect(r).toEqual({ ok: false, error: "duplicate" });
    expect(spy).not.toHaveBeenCalled();
    expect(result.current.views.map((v) => v.name)).toEqual(["OPEN"]);
  });

  it("restoring the same deleted view twice leaves one copy and sends once", () => {
    const { result, spy } = spied();
    act(() => void result.current.saveView("A"));
    let removed: Removed = null;
    act(() => {
      removed = result.current.deleteView(result.current.views[0].id);
    });
    spy.mockClear();
    const results: unknown[] = [];
    for (let i = 0; i < 2; i += 1) {
      act(() => {
        results.push(removed && result.current.restoreView(removed));
      });
    }
    expect(results).toEqual([{ ok: true }, { ok: false, error: "duplicate" }]);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(result.current.views).toHaveLength(1);
  });

  it("a view whose id is already stored under another name is refused", () => {
    const { result, spy } = spied();
    act(() => void result.current.saveView("A"));
    const other = { ...result.current.views[0], name: "Renamed" };
    spy.mockClear();
    let r: ReturnType<typeof result.current.restoreView> | undefined;
    act(() => {
      r = result.current.restoreView({ view: other, index: 0 });
    });
    expect(r).toEqual({ ok: false, error: "duplicate" });
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("useListKit saved views, unpinned behaviour (c1b fix round 1)", () => {
  it("reset columns keeps the saved views", () => {
    const { result } = setup("/credit-notes");
    act(() => void result.current.saveView("A"));
    act(() => result.current.resetColumns());
    expect(result.current.hidden).toEqual([]);
    expect(result.current.views.map((v) => v.name)).toEqual(["A"]);
  });

  it("sends a search cut to 200 characters", () => {
    window.history.replaceState(null, "", `/credit-notes?search=${"a".repeat(201)}`);
    const { store, save } = fakeStore(undefined);
    const { result } = kitWith(store);
    act(() => void result.current.saveView("Long"));
    expect((save.mock.calls[0][1][0] as ListView).search).toHaveLength(200);
  });

  it("sends no param value over 200 characters", () => {
    window.history.replaceState(
      null,
      "",
      `/credit-notes?status=${"a".repeat(201)}&from=2026-01-01`,
    );
    const { store, save } = fakeStore(undefined);
    const { result } = kitWith(store);
    act(() => void result.current.saveView("Long"));
    expect((save.mock.calls[0][1][0] as ListView).params).toEqual({ from: "2026-01-01" });
  });
});
