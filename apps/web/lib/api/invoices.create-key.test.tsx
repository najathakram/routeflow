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
import { createSubmitKey } from "@/lib/invoice-draft-storage";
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

it("W-2762: a changed body after a refusal keeps the key (the server stored none)", async () => {
  const { result } = renderHook(() => useCreateInvoice(), { wrapper });
  post.mockRejectedValueOnce({ response: { status: 400, data: { message: "bad" } } });
  post.mockResolvedValue({ data: { id: "inv-2" } });
  await act(() => result.current.mutateAsync(dto(10) as any).catch(() => undefined));
  const saved = await act(() => result.current.mutateAsync(dto(11) as any));
  expect(saved).toEqual({ id: "inv-2" }); // an ordinary save never says an earlier invoice was voided
  expect(keyOf(1)).toBe(keyOf(0));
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

it("W-2762: a 410 (the key's invoice was voided or deleted) posts once more by itself, under a new key", async () => {
  const { result } = renderHook(() => useCreateInvoice(), { wrapper });
  post.mockRejectedValueOnce(new Error("Network Error")); // unknown: the key is held
  post.mockRejectedValueOnce(removed());
  post.mockResolvedValue({ data: { id: "inv-3" } });
  await act(() => result.current.mutateAsync(dto() as any).catch(() => undefined));
  const saved = await act(() => result.current.mutateAsync(dto() as any));
  expect(saved).toEqual({ id: "inv-3", replacedRemoved: true });
  expect(post).toHaveBeenCalledTimes(3);
  expect(keyOf(1)).toBe(keyOf(0));
  expect(keyOf(2)).not.toBe(keyOf(1));
});

it("W-3296: a second post answered by a replay is not marked replacedRemoved", async () => {
  const { result } = renderHook(() => useCreateInvoice(), { wrapper });
  post.mockRejectedValueOnce(removed());
  post.mockResolvedValue({ data: { id: "inv-2", replayed: true } });
  const saved = await act(() => result.current.mutateAsync(dto() as any));
  expect(saved).toEqual({ id: "inv-2", replayed: true });
});

it("W-3296: the same contents typed again on a new form make a second invoice: it never sends the old key", async () => {
  post.mockResolvedValue({ data: { id: "inv-1" } });
  const first = renderHook(() => useCreateInvoice(), { wrapper });
  await act(() => first.result.current.mutateAsync(dto() as any));
  first.unmount();
  const weeksLater = renderHook(() => useCreateInvoice(), { wrapper });
  await act(() => weeksLater.result.current.mutateAsync(dto() as any));
  expect(post.mock.calls[1][1]).toEqual(post.mock.calls[0][1]);
  expect(keyOf(1)).toEqual(expect.any(String));
  expect(keyOf(1)).not.toBe(keyOf(0));
});

it("W-3296: two tabs with the same draft, pressed after its invoice was voided, make one new invoice", async () => {
  const live = new Map<string, string>(); // what the server holds: one invoice per key
  post.mockImplementation(async (_url: string, _body: unknown, cfg: any) => {
    const key = cfg.headers["Idempotency-Key"];
    if (key === "k-draft") throw removed();
    if (!live.has(key)) live.set(key, `inv-${live.size + 2}`);
    return { data: { id: live.get(key) } };
  });
  const tab = () => {
    const submitKey = createSubmitKey();
    submitKey.adopt("k-draft"); // both tabs restored the one stored draft
    return renderHook(() => useCreateInvoice(submitKey), { wrapper }).result;
  };
  const [one, two] = [tab(), tab()];
  await act(() => one.current.mutateAsync(dto() as any));
  await act(() => two.current.mutateAsync(dto() as any));
  expect(live.size).toBe(1);
  await act(() => two.current.mutateAsync(dto() as any)); // a second one on purpose still saves
  expect(live.size).toBe(2);
});

const conflict = () => ({
  response: { status: 409, data: { code: API_ERROR_CODES.INVOICE_CREATE_KEY_CONFLICT } },
});

it.each([
  ["K and its next key both voided", removed, /^[^~]+~2$/],
  ["an automatic post answered 409", conflict, /^[^~]+$/], // a random one
])("W-3296: %s: one press still saves", async (_n, second, third) => {
  const { result } = renderHook(() => useCreateInvoice(), { wrapper });
  post.mockRejectedValueOnce(removed()).mockRejectedValueOnce(second());
  post.mockResolvedValue({ data: { id: "inv-4" } });
  const saved = await act(() => result.current.mutateAsync(dto() as any));
  expect(saved).toEqual({ id: "inv-4", replacedRemoved: true });
  expect(post).toHaveBeenCalledTimes(3);
  expect(keyOf(1)).toBe(`${keyOf(0)}~1`);
  expect(keyOf(2)).toMatch(third);
  expect(keyOf(2)).not.toBe(keyOf(0));
});

it("W-3358: voided twice, the page left before the answer, opened again: one new invoice", async () => {
  const live = new Set<string>(); // what the server holds: one invoice per key
  post.mockImplementation(async (_url: string, _body: unknown, cfg: any) => {
    const key = cfg.headers["Idempotency-Key"];
    if (key === "k-draft" || key === "k-draft~1") throw removed();
    live.add(key);
    return { data: { id: key } };
  });
  for (let opened = 0; opened < 2; opened++) {
    const submitKey = createSubmitKey();
    submitKey.adopt("k-draft"); // the kept form still names the first key
    const { result } = renderHook(() => useCreateInvoice(submitKey), { wrapper });
    await act(() => result.current.mutateAsync(dto() as any));
  }
  expect([...live]).toEqual(["k-draft~2"]);
});

it("W-3296: the second post's answer is lost: the next press resends its key", async () => {
  const { result } = renderHook(() => useCreateInvoice(), { wrapper });
  post.mockRejectedValueOnce(removed()).mockRejectedValueOnce(new Error("Network Error"));
  post.mockResolvedValue({ data: { id: "inv-5" } });
  await act(() => result.current.mutateAsync(dto() as any).catch(() => undefined));
  await act(() => result.current.mutateAsync(dto() as any));
  expect(keyOf(2)).toBe(keyOf(1));
});

it("W-2762: after ten posts in one press the 410 is told, never a loop; the next press counts on", async () => {
  const { result } = renderHook(() => useCreateInvoice(), { wrapper });
  post.mockRejectedValue(removed());
  await act(() => expect(result.current.mutateAsync(dto() as any)).rejects.toEqual(removed()));
  expect(post).toHaveBeenCalledTimes(10);
  expect(keyOf(9)).toBe(`${keyOf(0)}~9`);
  post.mockResolvedValue({ data: { id: "inv-6" } });
  await act(() => result.current.mutateAsync(dto() as any));
  expect(keyOf(10)).toBe(`${keyOf(0)}~10`);
});

it("R-633d: the 410 reads as 'that invoice was voided or deleted', never 'your earlier invoice was saved'", () => {
  expect(genericToastCopy(removed())).toBe(INVOICE_REPLAY_TARGET_REMOVED_COPY);
});

const status = (s: number) => ({ response: { status: s, data: {} } });

it.each([400, 409, 500])("W-2762: a %i keeps the key", async (code) => {
  const { result } = renderHook(() => useCreateInvoice(), { wrapper });
  post.mockRejectedValue(status(code));
  await act(() => result.current.mutateAsync(dto() as any).catch(() => undefined));
  await act(() => result.current.mutateAsync(dto(11) as any).catch(() => undefined));
  expect(keyOf(1)).toBe(keyOf(0));
});

it("W-2762: the key comes from the holder it is given, and a success renews the key that was sent", async () => {
  const submitKey = { current: jest.fn(() => "held-1"), renew: jest.fn() };
  const { result } = renderHook(() => useCreateInvoice(submitKey), { wrapper });
  post.mockResolvedValue({ data: { id: "inv-1" } });
  await act(() => result.current.mutateAsync(dto() as any));
  expect(keyOf(0)).toBe("held-1");
  expect(submitKey.renew.mock.calls).toEqual([["held-1"]]);
});

it("W-2762: the app-wide toast is silent for no answer, a 5xx and an already saved invoice only", async () => {
  const client = createTestQueryClient();
  const { result } = renderHook(() => useCreateInvoice(), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  post.mockRejectedValue(status(500));
  await act(() => result.current.mutateAsync(dto() as any).catch(() => undefined));
  const meta = client.getMutationCache().getAll()[0].meta as {
    localErrorToast?: (e: unknown) => boolean;
  };
  const quiet = meta?.localErrorToast;
  expect(quiet).toEqual(expect.any(Function));
  const reused = {
    response: { status: 409, data: { code: API_ERROR_CODES.INVOICE_CREATE_KEY_CONFLICT } },
  };
  const errors = [new Error("Network Error"), status(500), reused, status(400), status(409)];
  expect(errors.map((e) => quiet!(e))).toEqual([true, true, true, false, false]);
});
