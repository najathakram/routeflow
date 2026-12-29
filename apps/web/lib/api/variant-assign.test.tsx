import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { useAssignToVariants } from "./variant-assign";

const post = jest.fn();
jest.mock("../api-client", () => ({ apiClient: { post: (...a: unknown[]) => post(...a) } }));

const body = { parentProductId: "p1", assignments: [{ productId: "v1", qty: 12 }] };
const keyOf = (call: number) => post.mock.calls[call][2]?.headers?.["Idempotency-Key"];

it("W-3467: one split keeps its key until an answer comes; the next split gets its own", async () => {
  const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => useAssignToVariants(), { wrapper });
  const send = () => act(async () => void (await result.current.mutateAsync(body).catch(() => {})));
  post.mockRejectedValueOnce(new Error("Network Error")).mockResolvedValue({ data: {} });

  await send(); // the answer is lost
  await send();
  await send(); // the same figures again, on purpose

  expect(keyOf(0)).toEqual(expect.any(String));
  expect(keyOf(1)).toBe(keyOf(0));
  expect(keyOf(2)).not.toBe(keyOf(0));
  expect(post.mock.calls[0].slice(0, 2)).toEqual(["/inventory/variant-assign", body]);
});
