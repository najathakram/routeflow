/**
 * W-3715: every form that creates something sends one Idempotency-Key per try. The key stays while the outcome is
 * unknown (also after the form is closed and opened again, where one record is meant), and a wanted second one after a
 * success gets a new key.
 */
import * as React from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mockPost = jest.fn();
jest.mock("../api-client", () => ({
  apiClient: { post: (...a: unknown[]) => mockPost(...a), get: jest.fn(), patch: jest.fn() },
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: { post: (...a: unknown[]) => mockPost(...a), get: jest.fn(), patch: jest.fn() },
}));

import {
  useCreatePartialInvoiceFromOrder,
  useCreateRecurringInvoice,
  useDuplicateInvoice,
} from "./invoices";
import { useConvertEstimateToInvoice, useCreateEstimate } from "./estimates";
import { useCreatePurchaseOrder } from "./inventory";
import { useRecordCommissionPayout } from "./sales-agents";
import { useCreateCreditNote } from "./credit-notes";
import { useCreateCreditMemo } from "./credit-memos";

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider
    client={new QueryClient({ defaultOptions: { mutations: { retry: false } } })}
  >
    {children}
  </QueryClientProvider>
);
const lost = () => Object.assign(new Error("Network Error"), { request: {} });
const refused = (status: number, data: object) =>
  Object.assign(new Error("x"), { response: { status, data } });
/** The header, or the credit memo's key in the body. */
const keys = () =>
  mockPost.mock.calls.map(([, b, o]) => o?.headers?.["Idempotency-Key"] ?? b?.returnKey);

type Door = [string, () => { mutateAsync: (v: any) => Promise<unknown> }, object, string];
const FORM_DOORS: Door[] = [
  ["estimate", () => useCreateEstimate(), { customerId: "c1", items: [] }, "/estimates"],
  [
    "repeating invoice",
    () => useCreateRecurringInvoice(),
    { customerId: "c1", items: [] },
    "/recurring-invoices",
  ],
  [
    "purchase order",
    () => useCreatePurchaseOrder(),
    { supplierId: "s1", items: [] },
    "/inventory/purchase-orders",
  ],
];
const TARGET_DOORS: Door[] = [
  [
    "split invoice",
    () => useCreatePartialInvoiceFromOrder(),
    { orderId: "o1", items: [{ orderItemId: "oi1", qty: 4 }] },
    "/invoices/from-order/o1/partial",
  ],
  ["duplicate", () => useDuplicateInvoice(), { id: "i1" }, "/invoices/i1/duplicate"],
  ["convert", () => useConvertEstimateToInvoice(), { id: "e1" }, "/estimates/e1/convert"],
  [
    "agent payout",
    () => useRecordCommissionPayout(),
    { id: "st1", amount: 40, method: "CASH" },
    "/commission-statements/st1/payouts",
  ],
  [
    "amount memo",
    () => useCreateCreditNote(),
    { customerId: "c1", invoiceId: "i1", amount: 5, reason: "Damaged" },
    "/credit-notes",
  ],
  [
    "product memo",
    () => useCreateCreditMemo(),
    { customerId: "c1", orderId: "o1", items: [], returnKey: "" },
    "/credit-memos",
  ],
];

beforeEach(() => mockPost.mockReset());

const press = async (r: { current: ReturnType<Door[1]> }, vars: object) => {
  await act(async () => void (await r.current.mutateAsync(vars).catch(() => {})));
};

describe.each([...FORM_DOORS, ...TARGET_DOORS])("%s", (_n, hook, vars, url) => {
  it("answer lost, pressed again: the same key; then a wanted second one: a new key", async () => {
    mockPost.mockRejectedValueOnce(lost()).mockResolvedValue({ data: { id: "x1", items: [] } });
    const { result } = renderHook(hook, { wrapper });
    await press(result, vars);
    await press(result, vars);
    await press(result, vars);
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(3));
    expect(mockPost.mock.calls[0][0]).toBe(url);
    const [first, again, second] = keys();
    expect(first).toBeTruthy();
    expect(again).toBe(first);
    expect(second).toBeTruthy();
    expect(second).not.toBe(first);
  });
});

describe.each(TARGET_DOORS)("%s", (_n, hook, vars) => {
  it("answer lost, form closed and opened again: still the same key", async () => {
    mockPost.mockRejectedValueOnce(lost()).mockResolvedValue({ data: { id: "x1", items: [] } });
    const one = renderHook(hook, { wrapper });
    await press(one.result, vars);
    one.unmount();
    await press(renderHook(hook, { wrapper }).result, vars);
    expect(keys()[0]).toBeTruthy();
    expect(keys()[1]).toBe(keys()[0]);
  });
});

it.each([
  ["amount memo", 4, { code: "IDEMPOTENCY_KEY_CONFLICT", savedCreditNoteId: "cn1" }],
  ["product memo", 5, { code: "INLINE_RETURN_KEY_REUSED_WITH_DIFFERENT_ITEMS", returnId: "r1" }],
  ["agent payout", 3, { code: "CREATE_KEY_CONFLICT", savedPayoutId: "p1" }],
] as const)(
  "%s: 'your first try was saved' ends that key, so the next press is not refused again",
  async (_n, at, data) => {
    const [, hook, vars] = TARGET_DOORS[at];
    mockPost
      .mockRejectedValueOnce(lost())
      .mockRejectedValueOnce(refused(409, data))
      .mockResolvedValue({ data: { id: "x2" } });
    const { result } = renderHook(hook, { wrapper });
    await press(result, vars);
    await press(result, { ...vars, amount: 7 });
    await press(result, { ...vars, amount: 7 });
    expect(keys()[1]).toBe(keys()[0]);
    expect(keys()[2]).not.toBe(keys()[0]);
  },
);

it("split: saved but not sent is a known outcome, so the next split of the order is another invoice", async () => {
  mockPost
    .mockRejectedValueOnce(
      refused(500, { code: "INVOICE_SEND_AFTER_CREATE_FAILED", invoiceId: "i9" }),
    )
    .mockResolvedValue({ data: { id: "i10" } });
  const [, hook, vars] = TARGET_DOORS[0];
  const { result } = renderHook(hook, { wrapper });
  await press(result, vars);
  await press(result, { ...vars, items: [{ orderItemId: "oi1", qty: 6 }] });
  expect(keys()[1]).not.toBe(keys()[0]);
});

it("what the key saved is gone: one press saves it again under a new key", async () => {
  mockPost
    .mockRejectedValueOnce(refused(410, { code: "CREATE_REPLAY_TARGET_REMOVED" }))
    .mockResolvedValue({ data: { id: "e2" } });
  const { result } = renderHook(FORM_DOORS[0][1], { wrapper });
  await press(result, FORM_DOORS[0][2]);
  expect(mockPost).toHaveBeenCalledTimes(2);
  expect(keys()[1]).not.toBe(keys()[0]);
});
