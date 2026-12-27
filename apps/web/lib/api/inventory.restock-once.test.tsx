import * as React from "react";
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useRecordPurchase } from "./inventory";

/** W-3289: a Quick restock sends one `Idempotency-Key` per attempt, so a press after a lost answer counts once. */
const post = jest.fn();
jest.mock("../api-client", () => ({
  apiClient: { post: (...a: unknown[]) => post(...a), get: jest.fn() },
}));

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
);
const body = { productId: "p1", quantity: 10, unitCost: 5 };
const keyOf = (n: number) =>
  (post.mock.calls[n][2] as { headers?: Record<string, string> } | undefined)?.headers?.[
    "Idempotency-Key"
  ];
const lost = Object.assign(new Error("Network Error"), { code: "ERR_NETWORK" });

beforeEach(() => post.mockReset());

describe("W-3289 useRecordPurchase: one Idempotency-Key per attempt", () => {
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

  it("W-2: after a success the same entry gets a new key", async () => {
    post.mockResolvedValue({ data: { id: "m1" } });
    const { result } = renderHook(() => useRecordPurchase(), { wrapper });
    await act(async () => void (await result.current.mutateAsync(body)));
    await act(async () => void (await result.current.mutateAsync(body)));
    expect(keyOf(1)).toEqual(expect.any(String));
    expect(keyOf(1)).not.toBe(keyOf(0));
  });
});
