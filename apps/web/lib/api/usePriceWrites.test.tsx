import * as React from "react";
import { act, renderHook, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, useMutation } from "@tanstack/react-query";
import {
  PRICE_WRITE_METHOD,
  priceWriteError,
  useSavePrices,
  useUndoPrices,
} from "./usePriceWrites";
import { ToastProvider, useToast } from "@routeflow/ui/web";
import { PACK_PRICE_WORDS } from "../pack-price-words";
import { priceGridKey } from "./usePriceGrid";
import { useUpdateProduct } from "./products";
import { productCustomerPricesKey } from "./useProductCustomerPrices";
import { productUnitsKey } from "./product-units";
import { queryClientWithGlobalErrorToast, refusal } from "@/test-utils/global-error-toast";

const mockPost = jest.fn();
jest.mock("../api-client", () => ({
  apiClient: {
    post: (...a: unknown[]) => mockPost(...a),
    patch: (...a: unknown[]) => mockPost(...a),
  },
}));

const wrap = (qc: QueryClient) =>
  function W({ children }: { children: React.ReactNode }) {
    return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
  };

describe("usePriceWrites", () => {
  beforeEach(() => mockPost.mockReset());

  it("saves with the contract path and puts the fresh grid in the cache", async () => {
    const grid = { productId: "p1", anchor: "pack", rows: [] };
    mockPost.mockResolvedValue({
      data: { revision: 8, auditId: "a1", undo: { patches: [], customerMoves: [] }, grid },
    });
    const qc = new QueryClient();
    const { result } = renderHook(() => useSavePrices("p1"), { wrapper: wrap(qc) });
    result.current.mutate({
      expectedRevision: 7,
      expectedPriceState: "ps",
      patches: [{ ref: "pack", tier: 1, to: 2 }],
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(PRICE_WRITE_METHOD).toBe("post");
    expect(mockPost).toHaveBeenCalledWith(
      "/products/p1/prices",
      expect.objectContaining({ expectedRevision: 7 }),
    );
    expect(qc.getQueryData(priceGridKey("p1"))).toBe(grid);
  });

  it("undo posts to the undo path; a stale answer reloads the grid", async () => {
    mockPost.mockRejectedValue({ response: { data: { code: "LADDER_REVISION_STALE" } } });
    const qc = new QueryClient();
    const spy = jest.spyOn(qc, "invalidateQueries");
    const { result } = renderHook(() => useUndoPrices("p1"), { wrapper: wrap(qc) });
    result.current.mutate({ auditId: "a1", expectedRevision: 8, expectedPriceState: "ps" });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(mockPost.mock.calls[0][0]).toBe("/products/p1/prices/undo");
    expect(spy).toHaveBeenCalledWith({ queryKey: priceGridKey("p1") });
  });

  it.each([
    ["answered", () => mockPost.mockResolvedValue({ data: { revision: 8, grid: {} } })],
    ["failed", () => mockPost.mockRejectedValue(new Error("lost"))],
  ])("W-3404 W5: a price window save that is %s takes the price words away", async (_end, end) => {
    end();
    const Query = wrap(new QueryClient());
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <Query>
        <ToastProvider>{children}</ToastProvider>
      </Query>
    );
    const { result } = renderHook(() => ({ save: useSavePrices("p1"), ...useToast() }), {
      wrapper,
    });
    act(
      () => void result.current.toast({ id: PACK_PRICE_WORDS, title: "Saved", duration: 60_000 }),
    );
    expect(screen.getByLabelText("Dismiss")).toBeInTheDocument();
    act(() =>
      result.current.save.mutate({ expectedRevision: 7, expectedPriceState: "ps", patches: [] }),
    );
    await waitFor(() => expect(screen.queryByLabelText("Dismiss")).toBeNull());
  });

  describe("every cached product the write may have left stale is refetched", () => {
    const ok = { data: { revision: 8, auditId: "a1", undo: { patches: [] }, grid: {} } };
    const KEYS = {
      product: ["products", "p1"],
      parent: ["products", "parent-1"], // the legacy parent embeds its variants' prices
      list: ["products", { search: "x" }], // the products list's quick-save reads its rows
      units: productUnitsKey("p1"),
      otherUnits: productUnitsKey("v1"),
      grid: priceGridKey("p1"),
      orders: ["orders", "o1"],
      history: ["audit-history", "Product", "p1"],
    } as const;
    const seeded = () => {
      const qc = new QueryClient();
      for (const k of Object.values(KEYS)) qc.setQueryData([...k], { seeded: true });
      return qc;
    };
    const stale = (qc: QueryClient, k: readonly unknown[]) =>
      qc.getQueryState([...k])?.isInvalidated === true;

    it("a successful save refetches the product, its parent, the lists and the units; never the grid it just wrote", async () => {
      mockPost.mockResolvedValue(ok);
      const qc = seeded();
      const { result } = renderHook(() => useSavePrices("p1"), { wrapper: wrap(qc) });
      result.current.mutate({ expectedRevision: 7, expectedPriceState: "ps", patches: [] });
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(stale(qc, KEYS.product)).toBe(true);
      expect(stale(qc, KEYS.parent)).toBe(true);
      expect(stale(qc, KEYS.list)).toBe(true);
      expect(stale(qc, KEYS.units)).toBe(true);
      expect(stale(qc, KEYS.otherUnits)).toBe(true);
      expect(stale(qc, KEYS.grid)).toBe(false);
      expect(stale(qc, KEYS.orders)).toBe(false);
      expect(stale(qc, KEYS.history)).toBe(true);
    });

    it("a product edit refreshes its History card", async () => {
      mockPost.mockResolvedValue({ data: {} });
      const qc = seeded();
      const { result } = renderHook(() => useUpdateProduct(), { wrapper: wrap(qc) });
      result.current.mutate({ id: "p1", pricePerUnit: 2 });
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(stale(qc, KEYS.history)).toBe(true);
    });

    it("a successful undo refetches the same caches", async () => {
      mockPost.mockResolvedValue(ok);
      const qc = seeded();
      const { result } = renderHook(() => useUndoPrices("p1"), { wrapper: wrap(qc) });
      result.current.mutate({ auditId: "a1", expectedRevision: 8, expectedPriceState: "ps" });
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(stale(qc, KEYS.product)).toBe(true);
      expect(stale(qc, KEYS.parent)).toBe(true);
      expect(stale(qc, KEYS.list)).toBe(true);
      expect(stale(qc, KEYS.units)).toBe(true);
      expect(stale(qc, KEYS.grid)).toBe(false);
    });

    it("a refused save leaves every one of them alone", async () => {
      mockPost.mockRejectedValue({ response: { data: { code: "PRICE_EDIT_INVALID" } } });
      const qc = seeded();
      const { result } = renderHook(() => useSavePrices("p1"), { wrapper: wrap(qc) });
      result.current.mutate({ expectedRevision: 7, expectedPriceState: "ps", patches: [] });
      await waitFor(() => expect(result.current.isError).toBe(true));
      for (const k of Object.values(KEYS)) expect(stale(qc, k)).toBe(false);
    });
  });

  describe("customer prices go stale with a write", () => {
    const ok = {
      data: { revision: 8, auditId: "a1", undo: { patches: [], customerMoves: [] }, grid: {} },
    };
    const saveWith = async (extra: Record<string, unknown>) => {
      mockPost.mockResolvedValue(ok);
      const qc = new QueryClient();
      const spy = jest.spyOn(qc, "invalidateQueries");
      const { result } = renderHook(() => useSavePrices("p1"), { wrapper: wrap(qc) });
      result.current.mutate({
        expectedRevision: 7,
        expectedPriceState: "ps",
        patches: [],
        ...extra,
      });
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      return spy;
    };

    it("a save that wrote customer moves or Keeps refetches the product's customer prices", async () => {
      const spy = await saveWith({
        customerMoves: [{ customerId: "c1", ref: "case", tier: 1, from: null, to: 9 }],
      });
      expect(spy).toHaveBeenCalledWith({ queryKey: productCustomerPricesKey("p1") });
    });

    it("a save with no customer moves leaves them alone", async () => {
      const customers = { queryKey: productCustomerPricesKey("p1") };
      expect(await saveWith({ customerMoves: [] })).not.toHaveBeenCalledWith(customers);
      expect(await saveWith({})).not.toHaveBeenCalledWith(customers);
    });

    it("a successful undo refetches the customers too (it reversed customer prices server-side)", async () => {
      mockPost.mockResolvedValue(ok);
      const qc = new QueryClient();
      const spy = jest.spyOn(qc, "invalidateQueries");
      const { result } = renderHook(() => useUndoPrices("p1"), { wrapper: wrap(qc) });
      result.current.mutate({ auditId: "a1", expectedRevision: 8, expectedPriceState: "ps" });
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(spy).toHaveBeenCalledWith({ queryKey: productCustomerPricesKey("p1") });
    });

    it("a stale undo reloads the customers along with the grid", async () => {
      mockPost.mockRejectedValue({ response: { data: { code: "LADDER_REVISION_STALE" } } });
      const qc = new QueryClient();
      const spy = jest.spyOn(qc, "invalidateQueries");
      const { result } = renderHook(() => useUndoPrices("p1"), { wrapper: wrap(qc) });
      result.current.mutate({ auditId: "a1", expectedRevision: 8, expectedPriceState: "ps" });
      await waitFor(() => expect(result.current.isError).toBe(true));
      expect(spy).toHaveBeenCalledWith({ queryKey: priceGridKey("p1") });
      expect(spy).toHaveBeenCalledWith({ queryKey: productCustomerPricesKey("p1") });
    });
  });

  it("a stale save does not refetch the grid", async () => {
    mockPost.mockRejectedValue({ response: { data: { code: "LADDER_REVISION_STALE" } } });
    const qc = new QueryClient();
    const spy = jest.spyOn(qc, "invalidateQueries");
    const { result } = renderHook(() => useSavePrices("p1"), { wrapper: wrap(qc) });
    result.current.mutate({ expectedRevision: 7, expectedPriceState: "ps", patches: [] });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(priceWriteError(result.current.error)?.code).toBe("stale");
    expect(spy).not.toHaveBeenCalled();
  });

  it("maps the contract's errors to words", () => {
    const e = (code: string, problems?: string[]) =>
      priceWriteError({ response: { data: { code, problems } } });
    expect(e("LADDER_REVISION_STALE")?.copy).toBe(
      "Prices changed since you opened this; review and save again",
    );
    expect(e("PRICE_EDIT_INVALID", ["x"])?.problems).toEqual(["x"]);
    expect(e("PRICING_RULES_NOT_READY")?.code).toBe("rules");
    expect(e("PRICE_UNDO_UNAVAILABLE")?.code).toBe("unavailable");
    expect(e("FAMILY_PRICE_AUTHORITY")).toMatchObject({
      code: "family",
      copy: expect.stringContaining("set on its family"),
    });
    expect(priceWriteError(new Error("boom"))?.code).toBe("other");
    expect(priceWriteError(null)).toBeNull();
  });

  it("B986: an unknown code (or no code) maps to the generic copy; a raw server message never becomes copy", () => {
    const GENERIC = "Couldn't save prices. Try again.";
    const raw = "SQL boom secret";
    const unknown = priceWriteError({
      response: { data: { code: "SOMETHING_NEW", message: raw, problems: [raw] } },
    });
    expect(unknown).toEqual({ code: "other", copy: GENERIC, problems: [] });
    expect(JSON.stringify(unknown)).not.toContain(raw);
    expect(priceWriteError({ response: { data: { message: raw } } })?.copy).toBe(GENERIC);
    expect(priceWriteError(new Error(raw))?.copy).toBe(GENERIC);
    expect(JSON.stringify(priceWriteError(new Error(raw)))).not.toContain(raw);
  });

  it("NIT-2: a code that is an Object.prototype name is an unknown code, not a table hit", () => {
    const GENERIC = "Couldn't save prices. Try again.";
    for (const code of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
      expect(priceWriteError({ response: { data: { code, problems: ["x"] } } })).toEqual({
        code: "other",
        copy: GENERIC,
        problems: [],
      });
    }
  });

  describe("M4: the page owns the error UI, so the app-wide toast stays quiet", () => {
    const SAVE = { expectedRevision: 7, expectedPriceState: "ps", patches: [] };
    const stale = () => refusal(409, { code: "LADDER_REVISION_STALE" });

    it("a stale save raises no global toast (the edit bar's notice is the one message)", async () => {
      mockPost.mockRejectedValue(stale());
      const toast = jest.fn();
      const qc = queryClientWithGlobalErrorToast(toast);
      const { result } = renderHook(() => useSavePrices("p1"), { wrapper: wrap(qc) });
      result.current.mutate(SAVE);
      await waitFor(() => expect(result.current.isError).toBe(true));
      expect(toast).not.toHaveBeenCalled();
    });

    it("an unmapped save failure raises no global toast either (the bar says the generic copy)", async () => {
      mockPost.mockRejectedValue(refusal(500, { message: "SQL boom secret" }));
      const toast = jest.fn();
      const qc = queryClientWithGlobalErrorToast(toast);
      const { result } = renderHook(() => useSavePrices("p1"), { wrapper: wrap(qc) });
      result.current.mutate(SAVE);
      await waitFor(() => expect(result.current.isError).toBe(true));
      expect(toast).not.toHaveBeenCalled();
    });

    it("a failed undo raises no global toast (the status line says Couldn't undo)", async () => {
      mockPost.mockRejectedValue(refusal(500, { message: "boom" }));
      const toast = jest.fn();
      const qc = queryClientWithGlobalErrorToast(toast);
      const { result } = renderHook(() => useUndoPrices("p1"), { wrapper: wrap(qc) });
      result.current.mutate({ auditId: "a1", expectedRevision: 8, expectedPriceState: "ps" });
      await waitFor(() => expect(result.current.isError).toBe(true));
      expect(toast).not.toHaveBeenCalled();
    });

    it("control: a mutation without the meta still gets the global toast", async () => {
      const toast = jest.fn();
      const qc = queryClientWithGlobalErrorToast(toast);
      const { result } = renderHook(
        () => useMutation({ mutationFn: () => Promise.reject(refusal(500, { message: "boom" })) }),
        { wrapper: wrap(qc) },
      );
      result.current.mutate();
      await waitFor(() => expect(result.current.isError).toBe(true));
      expect(toast).toHaveBeenCalledTimes(1);
    });
  });
});
