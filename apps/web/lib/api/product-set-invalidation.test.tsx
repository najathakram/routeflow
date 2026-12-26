import * as React from "react";
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/**
 * B1215: every mutation that changes WHICH products exist or which are sellable (family create /
 * variant edit, activate / deactivate / update, bulk group-as-variants, import resolution) must
 * refresh the whole product set through the shared `invalidateProductSet` - ["products"] AND the
 * stock views keyed ["inventory"] - so a changed catalog never leaves a stale stock table or
 * picker behind.
 */

jest.mock("../api-client", () => ({
  apiClient: {
    get: jest.fn().mockResolvedValue({ data: {} }),
    post: jest.fn().mockResolvedValue({ data: {} }),
    patch: jest.fn().mockResolvedValue({ data: {} }),
    delete: jest.fn().mockResolvedValue({ data: {} }),
  },
}));

import {
  useUpdateProduct,
  useReactivateProduct,
  useDeactivateProduct,
  useBulkAssignParent,
} from "./products";
import { useCreateFamily, useUpdateFamilyVariants } from "./product-families";
import { useCreateVariant, useCreateBrandNew, useCompleteSetup } from "./import-resolution";
import { useAssignToVariants } from "./variant-assign";

function setup<T>(useHook: () => T) {
  const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  const spy = jest.spyOn(qc, "invalidateQueries");
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(useHook, { wrapper });
  const keys = () =>
    spy.mock.calls.map((c) => JSON.stringify((c[0] as { queryKey: unknown }).queryKey));
  return { result, keys };
}

async function run(mutate: () => Promise<unknown>) {
  await act(async () => {
    await mutate();
  });
}

describe("product mutation hooks refresh the whole product set (products + inventory)", () => {
  it.each([
    [
      "useUpdateProduct",
      () => useUpdateProduct(),
      (r: any) => r.mutateAsync({ id: "p1", name: "x" }),
    ],
    ["useReactivateProduct", () => useReactivateProduct(), (r: any) => r.mutateAsync({ id: "p1" })],
    ["useDeactivateProduct", () => useDeactivateProduct(), (r: any) => r.mutateAsync("p1")],
    [
      "useBulkAssignParent",
      () => useBulkAssignParent(),
      (r: any) =>
        r.mutateAsync({ parentProductId: "f1", assignments: [{ id: "p1", variantName: "Mint" }] }),
    ],
    [
      "useCreateFamily",
      () => useCreateFamily(),
      (r: any) => r.mutateAsync({ name: "Sample Pod", variants: [] }),
    ],
    [
      "useUpdateFamilyVariants",
      () => useUpdateFamilyVariants("f1"),
      (r: any) => r.mutateAsync({ variants: [] }),
    ],
    [
      "useCreateVariant",
      () => useCreateVariant(),
      (r: any) => r.mutateAsync({ parentProductId: "f1", variantName: "Mint" }),
    ],
    ["useCreateBrandNew", () => useCreateBrandNew(), (r: any) => r.mutateAsync({ name: "Sample" })],
    [
      "useAssignToVariants",
      () => useAssignToVariants(),
      (r: any) => r.mutateAsync({ parentProductId: "f1", assignments: [] }),
    ],
    [
      "useCompleteSetup",
      () => useCompleteSetup(),
      (r: any) => r.mutateAsync({ id: "p1", data: {} }),
    ],
  ])("%s invalidates ['products'] and ['inventory']", async (_name, hook, call) => {
    const { result, keys } = setup(hook as () => any);
    await run(() => call(result.current));
    expect(keys()).toEqual(
      expect.arrayContaining([JSON.stringify(["products"]), JSON.stringify(["inventory"])]),
    );
  });
});

describe("useUpdateProduct waits for the product refetch (P0 2026-10-14: no stale tier window)", () => {
  it("mutateAsync resolves only after the invalidated products query has refetched", async () => {
    const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    let release!: () => void;
    let fetches = 0;
    const fetcher = () => {
      fetches += 1;
      return fetches === 1
        ? Promise.resolve({ priceTier4: "21.00" })
        : new Promise((res) => {
            release = () => res({ priceTier4: "19.50" });
          });
    };
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const { useQuery } = jest.requireActual("@tanstack/react-query");
    const { result } = renderHook(
      () => ({
        product: useQuery({ queryKey: ["products", "p1"], queryFn: fetcher }),
        update: useUpdateProduct(),
      }),
      { wrapper },
    );
    await act(async () => {
      await Promise.resolve();
    });
    let resolved = false;
    let pending!: Promise<unknown>;
    act(() => {
      pending = result.current.update
        .mutateAsync({ id: "p1", priceTier4: "19.50" })
        .then(() => (resolved = true));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(fetches).toBe(2);
    expect(resolved).toBe(false); // still waiting on the refetch
    await act(async () => {
      release();
      await pending;
    });
    expect(resolved).toBe(true);
    expect(qc.getQueryData(["products", "p1"])).toEqual({ priceTier4: "19.50" });
  });
});

describe("useUpdateProduct does not wait for History (W-3030)", () => {
  it("mutateAsync resolves while the History reload is still running", async () => {
    const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const spy = jest
      .spyOn(qc, "invalidateQueries")
      .mockImplementation((f: any) =>
        f.queryKey[0] === "audit-history" ? new Promise<void>(() => {}) : Promise.resolve(),
      );
    const { result } = renderHook(() => useUpdateProduct(), {
      wrapper: ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>,
    });
    await run(() => result.current.mutateAsync({ id: "p1", name: "x" }));
    expect(spy).toHaveBeenCalledWith({ queryKey: ["audit-history", "Product", "p1"] });
  }, 5_000);
});
