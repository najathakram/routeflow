import * as React from "react";
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useProductCount, useRecordPurchase } from "./inventory";

/** W-3289: one Quick restock window sends one `Idempotency-Key` with every press, so a repeated entry counts once. */
const post = jest.fn();
jest.mock("../api-client", () => ({
  apiClient: { post: (...a: unknown[]) => post(...a), get: jest.fn() },
}));

let client = new QueryClient();
const wrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={client}>{children}</QueryClientProvider>
);
const body = { productId: "p1", quantity: 10, unitCost: 5 };
const keyOf = (n: number) =>
  (post.mock.calls[n][2] as { headers?: Record<string, string> } | undefined)?.headers?.[
    "Idempotency-Key"
  ];
const lost = Object.assign(new Error("Network Error"), { code: "ERR_NETWORK" });

beforeEach(() => {
  post.mockReset();
  client = new QueryClient();
});

describe("W-3289 useRecordPurchase: one Idempotency-Key per open window", () => {
  it("W-1: the press after a lost answer carries the same header and the same body", async () => {
    post.mockRejectedValueOnce(lost).mockResolvedValue({ data: { id: "m1" } });
    const { result } = renderHook(() => useRecordPurchase(), { wrapper });
    await act(async () => void (await result.current.mutateAsync(body).catch(() => undefined)));
    await act(async () => void (await result.current.mutateAsync({ ...body })));
    expect(keyOf(0)).toEqual(expect.any(String));
    expect(keyOf(1)).toBe(keyOf(0));
    expect(post.mock.calls[0][1]).toStrictEqual(body);
    expect(post.mock.calls[1][1]).toStrictEqual(body);
  });

  it("W-2: one window always sends the same key, after a save and a refusal too; a new window has a new one", async () => {
    const window1 = renderHook(() => useRecordPurchase(), { wrapper });
    const press = (hook: typeof window1, data = body) =>
      act(async () => void (await hook.result.current.mutateAsync(data).catch(() => undefined)));
    post.mockResolvedValueOnce({ data: { id: "m1" } }); // a double click: the first answer arrives,
    post.mockRejectedValueOnce(lost); // the second is lost
    post.mockRejectedValueOnce({ response: { status: 400, data: {} } });
    post.mockResolvedValue({ data: { id: "m1" } });
    for (let i = 0; i < 4; i++) await press(window1);
    await press(window1, { ...body, quantity: 12 });
    expect(new Set([0, 1, 2, 3, 4].map(keyOf)).size).toBe(1);
    await press(renderHook(() => useRecordPurchase(), { wrapper }));
    expect(keyOf(5)).toEqual(expect.any(String));
    expect(keyOf(5)).not.toBe(keyOf(0));
  });

  it("W-3: after a lost answer the stock figures are read again", async () => {
    post.mockRejectedValueOnce(lost);
    const reread = jest.spyOn(client, "invalidateQueries");
    const { result } = renderHook(() => useRecordPurchase(), { wrapper });
    await act(async () => void (await result.current.mutateAsync(body).catch(() => undefined)));
    expect(reread.mock.calls.map(([f]) => f?.queryKey)).toEqual([["inventory"], ["products"]]);
  });
});

const remove = (quantity: number) => ({
  mode: "ADJUST",
  sign: "-",
  parts: [{ unit: null, quantity }],
  reason: "DAMAGED",
});

describe.each<[string, () => any, object, object]>([
  ["useRecordPurchase", () => useRecordPurchase(), body, { ...body, quantity: 12 }],
  ["useProductCount", () => useProductCount("p1"), remove(10), remove(12)],
])("W-3412 %s: the window's key, and the button's for one entry", (_name, useHook, ten, twelve) => {
  it("one key for every entry of a window; after again() only that entry has the new one; never in the body", async () => {
    post.mockResolvedValue({ data: {} });
    const first = renderHook(() => useHook(), { wrapper });
    const press = (hook: typeof first, entry: object) =>
      act(async () => void (await hook.result.current.mutateAsync(entry)));
    for (const entry of [ten, twelve, ten]) await press(first, entry);
    await press(
      renderHook(() => useHook(), { wrapper }),
      ten,
    );
    act(() => first.result.current.again(ten, "button-key"));
    for (const entry of [{ ...ten }, twelve, ten]) await press(first, entry);

    const windowKey = keyOf(0);
    expect(windowKey).toEqual(expect.any(String));
    expect([keyOf(1), keyOf(2)]).toEqual([windowKey, windowKey]);
    expect(keyOf(3)).toEqual(expect.any(String));
    expect(keyOf(3)).not.toBe(windowKey);
    expect([4, 5, 6].map(keyOf)).toEqual(["button-key", windowKey, "button-key"]);
    expect(post.mock.calls.map((c) => c[1])).toStrictEqual([
      ten,
      twelve,
      ten,
      ten,
      ten,
      twelve,
      ten,
    ]);
  });
});
