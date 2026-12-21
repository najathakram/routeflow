import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { usePasteList } from "./use-paste-list";

/**
 * W-2475: lookups, the exact-hit rule, grouping and the confirm click. The lookup (`resolveCode`) and the add
 * (`addLine`) are the two seams; everything between is the hook's own logic.
 */
const mockToast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { role: "OPERATOR" } }),
}));
jest.mock("@/lib/api/billing", () => ({
  useSubscription: () => ({
    isSuccess: true,
    isError: false,
    data: { flags: [] },
    refetch: jest.fn(),
  }),
}));
const mockFetchUnits = jest.fn();
jest.mock("@/lib/api/product-units", () => ({
  UNITS_FLAG: "flag.units_v1",
  productUnitsKey: (id: string) => ["product-units", id],
  fetchProductUnits: (id: string) => mockFetchUnits(id),
}));

const chips = {
  id: "p1",
  name: "Acme Chips",
  sku: "ACME-100",
  unitSku: "ACME-100U",
  barcode: null,
  barcodes: [],
  unit: "case",
  unitsPerBox: 12,
  pricePerUnit: "30.00",
  isActive: true,
};
const soda = { ...chips, id: "p2", name: "Acme Soda", sku: "ACME-200", unitSku: null };
const hit = (product: unknown, source = "sku") => ({ product, source });

type Resolve = (code: string, opts?: { timeoutMs?: number }) => Promise<unknown>;
const wrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    {children}
  </QueryClientProvider>
);

function setup(
  text: string,
  resolve: Resolve,
  addLine: jest.Mock = jest.fn(() => ({ created: true })),
) {
  const onAdded = jest.fn();
  const onDone = jest.fn();
  const view = renderHook(
    () =>
      usePasteList({
        text,
        addLine: addLine as never,
        tierFor: () => 1,
        lines: [],
        onAdded,
        onDone,
        resolveCode: resolve as never,
        debounceMs: 0,
      }),
    { wrapper },
  );
  return { ...view, addLine, onAdded, onDone };
}
const settled = (r: { current: ReturnType<typeof usePasteList> }) =>
  waitFor(() => expect(r.current.checking).toBe(0));

beforeEach(() => jest.clearAllMocks());

describe("usePasteList", () => {
  it("'00123' against a product whose SKU is '123' is a suggestion, never added", async () => {
    const resolve = jest.fn().mockResolvedValue(hit({ ...chips, sku: "123", unitSku: null }));
    const { result, addLine } = setup("00123, 2", resolve);
    await settled(result);
    expect(result.current.rows[0]).toMatchObject({ status: "unmatched" });
    expect(result.current.rows[0].reason).toMatch(/^No exact match\. Did you mean 123/);
    expect(result.current.readyCount).toBe(0);
    act(() => result.current.confirm());
    expect(addLine).not.toHaveBeenCalled();
  });

  it("an archived exact hit is 'archived'; archived with source 'search' is 'no exact match'", async () => {
    const archived = { ...chips, isActive: false };
    const a = setup(
      "ACME-100, 1",
      jest.fn().mockResolvedValue({ archived: true, product: archived, source: "sku" }),
    );
    await settled(a.result);
    expect(a.result.current.rows[0].reason).toBe("This product is archived");
    const b = setup(
      "ACME-100, 1",
      jest.fn().mockResolvedValue({ archived: true, product: archived, source: "search" }),
    );
    await settled(b.result);
    expect(b.result.current.rows[0].reason).toMatch(/^No exact match/);
  });

  it("suggestion, ambiguous and not-found are unmatched; a thrown lookup is a retry row; retry re-runs only failed rows; at most 4 lookups at once", async () => {
    const resolve = jest.fn(async (code: string) => {
      if (code === "SUG")
        return {
          product: chips,
          source: "search",
          ambiguous: true,
          suggestion: true,
          matches: [chips],
        };
      if (code === "AMB")
        return { product: chips, source: "search", ambiguous: true, matches: [chips, soda] };
      if (code === "NONE") return { notFound: true };
      if (code === "BOOM") throw new Error("offline");
      return hit(chips);
    });
    const { result } = setup("SUG, 1\nAMB, 1\nNONE, 1\nBOOM, 1\nACME-100, 1", resolve);
    await settled(result);
    const by = (code: string) => result.current.rows.find((r) => r.code === code)!;
    expect(by("SUG").reason).toMatch(/^No exact match/);
    expect(by("AMB").reason).toBe("More than one product matches. Add it from search.");
    expect(by("NONE").reason).toBe("No product with this code");
    expect(by("BOOM")).toMatchObject({ status: "unmatched", canRetry: true });
    expect(by("ACME-100").status).toBe("ready");
    expect(by("NONE").canRetry).toBeFalsy();

    resolve.mockClear();
    resolve.mockImplementation(async () => hit(chips));
    act(() => result.current.retry());
    await settled(result);
    expect(resolve.mock.calls.map((c) => c[0])).toEqual(["BOOM"]);
    expect(by("BOOM").status).toBeDefined();
  });

  it("at most 4 lookups run at once, each with the scan deadline", async () => {
    let inFlight = 0;
    let peak = 0;
    const resolve = jest.fn(async (code: string) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight--;
      return hit({ ...chips, id: code, sku: code, unitSku: null });
    });
    const text = Array.from({ length: 9 }, (_, i) => `C${i}, 1`).join("\n");
    const { result } = setup(text, resolve);
    await waitFor(() =>
      expect(result.current.rows.filter((r) => r.status === "ready")).toHaveLength(9),
    );
    expect(peak).toBe(4);
    expect(resolve).toHaveBeenCalledWith("C0", { timeoutMs: 6000 });
  });

  it("a family container is unmatched and never reaches addLine", async () => {
    const family = { ...chips, kind: "FAMILY" };
    const { result, addLine } = setup("ACME-100, 1", jest.fn().mockResolvedValue(hit(family)));
    await settled(result);
    expect(result.current.rows[0]).toMatchObject({ status: "unmatched" });
    expect(result.current.rows[0].reason).toMatch(/product family/);
    act(() => result.current.confirm());
    expect(addLine).not.toHaveBeenCalled();
  });

  it("two codes for one product and unit show one row, 'Listed twice: 2 + 3 = 5'; a SKU and a unit code of one product stay two rows", async () => {
    const resolve = jest.fn().mockImplementation(async () => hit(chips));
    const twice = setup("ACME-100, 2\nACME-100, 3", resolve);
    await settled(twice.result);
    expect(twice.result.current.rows).toHaveLength(1);
    expect(twice.result.current.rows[0].listedTwice).toBe("Listed twice: 2 + 3 = 5");
    act(() => twice.result.current.confirm());
    expect(twice.addLine).toHaveBeenCalledTimes(1);
    expect(twice.addLine).toHaveBeenCalledWith(chips, "BOX", {
      ordered: { qty: { qty: 60, boxes: 5, pieces: 0 } },
    });
    const two = setup("ACME-100, 2\nACME-100U, 3", resolve);
    await settled(two.result);
    expect(two.result.current.rows).toHaveLength(2);
    expect(two.result.current.rows.map((r) => r.listedTwice)).toEqual([undefined, undefined]);
  });

  it("a sum above 9999 is an error row", async () => {
    const { result } = setup(
      "ACME-100, 9000\nACME-100, 2000",
      jest.fn().mockResolvedValue(hit(chips)),
    );
    await settled(result);
    expect(result.current.readyCount).toBe(0);
    expect(result.current.rows[0].status).toBe("unmatched");
  });

  it("confirm calls addLine once per ready row, in order, one at a time, each with `ordered`", async () => {
    const resolve = jest.fn(async (code: string) => hit(code === "ACME-200" ? soda : chips));
    const log: string[] = [];
    const addLine = jest.fn((p: { id: string }) => {
      log.push(`start ${p.id}`);
      log.push(`end ${p.id}`);
      return { created: true };
    });
    const { result } = setup("ACME-200, 1\nACME-100, 2", resolve, addLine);
    await settled(result);
    act(() => result.current.confirm());
    expect(log).toEqual(["start p2", "end p2", "start p1", "end p1"]);
    for (const call of addLine.mock.calls as unknown as [
      unknown,
      string,
      Record<string, unknown>,
    ][]) {
      expect(call[1]).toBe("BOX");
      expect(Object.keys(call[2])).toEqual(["ordered"]);
    }
  });

  it("a refused add is reported as not added and not counted", async () => {
    const resolve = jest.fn(async (code: string) => hit(code === "ACME-200" ? soda : chips));
    const addLine = jest.fn((p: { id: string }) =>
      p.id === "p2" ? { created: false, refused: true } : { created: true },
    );
    const { result } = setup("ACME-100, 1\nACME-200, 1", resolve, addLine);
    await settled(result);
    act(() => result.current.confirm());
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Added 1 line from your list" }),
    );
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: "1 row not added" }));
  });

  it("one success toast, at most one 'not added' toast, onAdded once", async () => {
    const resolve = jest.fn(async (code: string) =>
      code === "NONE" ? { notFound: true } : hit(code === "ACME-200" ? soda : chips),
    );
    const { result, onAdded, onDone } = setup("ACME-100, 1\nACME-200, 1\nNONE, 1\nBAD", resolve);
    await settled(result);
    act(() => result.current.confirm());
    const titles = mockToast.mock.calls.map((c) => c[0].title);
    expect(titles).toEqual(["Added 2 lines from your list", "2 rows not added"]);
    expect(onAdded).toHaveBeenCalledTimes(1);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("201 rows are refused whole: no lookup runs", async () => {
    const resolve = jest.fn();
    const text = Array.from({ length: 201 }, (_, i) => `S${i}, 1`).join("\n");
    const { result } = setup(text, resolve);
    await waitFor(() => expect(result.current.tooMany).toBe(true));
    expect(resolve).not.toHaveBeenCalled();
  });
  it("a lookup that answers after the dialog closed is dropped: the reopened list looks it up again", async () => {
    let release: (v: unknown) => void = () => {};
    const resolve = jest
      .fn()
      .mockImplementationOnce(() => new Promise((r) => (release = r)))
      .mockImplementation(async () => hit({ ...chips, id: "p3" }));
    const view = renderHook(
      ({ open }: { open: boolean }) =>
        usePasteList({
          text: "ACME-100, 1",
          addLine: jest.fn() as never,
          tierFor: () => 1,
          lines: [],
          onAdded: jest.fn(),
          onDone: jest.fn(),
          resolveCode: resolve as never,
          debounceMs: 0,
          open,
        }),
      { wrapper, initialProps: { open: true } },
    );
    await waitFor(() => expect(resolve).toHaveBeenCalledTimes(1));
    view.rerender({ open: false });
    await act(async () => release(hit(chips)));
    view.rerender({ open: true });
    await waitFor(() => expect(resolve).toHaveBeenCalledTimes(2));
    await settled(view.result);
    expect(view.result.current.rows[0].product?.id).toBe("p3");
  });
});
