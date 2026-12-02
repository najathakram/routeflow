import * as React from "react";
import { renderHook, act } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "@/test-utils/render";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import {
  INVOICE_CREATE_KEY_REUSED_COPY,
  INVOICE_REPLAY_TARGET_REMOVED_COPY,
} from "@routeflow/types/sale-attempt";
import { API_ERROR_CODES } from "@routeflow/types";
import { useCreateInvoice } from "./invoices";

/**
 * IF-1a: POST /invoices carries one Idempotency-Key per create attempt, as a HEADER. A retry of the same body after an
 * unknown outcome sends the SAME key (the server replays the first invoice); a success ends the attempt (the next
 * create is a new key); a changed body after a known outcome is a new attempt.
 */
const post = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: { post: (...a: unknown[]) => post(...a), get: jest.fn(), patch: jest.fn() },
}));

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={createTestQueryClient()}>{children}</QueryClientProvider>
);
const dto = (unitPrice = 10) => ({
  customerId: "c1",
  items: [{ description: "Widget", qty: 1, unitPrice }],
});
const keyOf = (call: number) => post.mock.calls[call][2]?.headers?.["Idempotency-Key"];

beforeEach(() => post.mockReset());

it("a retry after a dropped connection resends the same key; a success ends the attempt", async () => {
  const { result } = renderHook(() => useCreateInvoice(), { wrapper });
  post.mockRejectedValueOnce(new Error("Network Error")); // no response: the outcome is unknown
  post.mockResolvedValue({ data: { id: "inv-1" } });
  await act(() => result.current.mutateAsync(dto() as any).catch(() => undefined));
  await act(() => result.current.mutateAsync(dto() as any));
  await act(() => result.current.mutateAsync(dto() as any));
  expect(post.mock.calls[0][0]).toBe("/invoices");
  expect(post.mock.calls[0][1]).toEqual(dto()); // the key never rides in the body
  expect(keyOf(0)).toEqual(expect.any(String));
  expect(keyOf(1)).toBe(keyOf(0));
  expect(keyOf(2)).not.toBe(keyOf(1)); // a deliberate second invoice is a new attempt
});

it("a changed body after a definitive refusal is a new key", async () => {
  const { result } = renderHook(() => useCreateInvoice(), { wrapper });
  post.mockRejectedValueOnce({ response: { status: 400, data: { message: "bad" } } });
  post.mockResolvedValue({ data: { id: "inv-2" } });
  await act(() => result.current.mutateAsync(dto(10) as any).catch(() => undefined));
  await act(() => result.current.mutateAsync(dto(11) as any));
  expect(keyOf(1)).not.toBe(keyOf(0));
});

it("the reused-key 409 reads as 'your earlier invoice was saved'", () => {
  const err = {
    response: { status: 409, data: { code: API_ERROR_CODES.INVOICE_CREATE_KEY_CONFLICT } },
  };
  expect(genericToastCopy(err)).toBe(INVOICE_CREATE_KEY_REUSED_COPY);
});

const removed = () => ({
  response: { status: 410, data: { code: API_ERROR_CODES.INVOICE_REPLAY_TARGET_REMOVED } },
});

it("R-633d: after the 410 (the key's invoice was voided or deleted) the same body is a new key", async () => {
  const { result } = renderHook(() => useCreateInvoice(), { wrapper });
  post.mockRejectedValueOnce(new Error("Network Error")); // unknown: the key is held
  post.mockRejectedValueOnce(removed());
  post.mockResolvedValue({ data: { id: "inv-3" } });
  await act(() => result.current.mutateAsync(dto() as any).catch(() => undefined));
  await act(() => result.current.mutateAsync(dto() as any).catch(() => undefined));
  await act(() => result.current.mutateAsync(dto() as any));
  expect(keyOf(1)).toBe(keyOf(0));
  expect(keyOf(2)).not.toBe(keyOf(1));
});

it("R-633d: the 410 reads as 'that invoice was voided or deleted', never 'your earlier invoice was saved'", () => {
  expect(genericToastCopy(removed())).toBe(INVOICE_REPLAY_TARGET_REMOVED_COPY);
});
