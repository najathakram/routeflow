/**
 * W-3455: a send names the version the person was shown. On INVOICE_STALE the latest is read into the cache, and the
 * send repeats itself once, only when nothing shown has changed.
 */
import * as React from "react";
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { API_ERROR_CODES } from "@routeflow/types";
import { apiClient } from "@/lib/api-client";
import { refusal } from "@/test-utils/global-error-toast";
import { useSendInvoice, useSendInvoiceEmail } from "./invoices";

jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

const post = apiClient.post as jest.Mock;
const get = apiClient.get as jest.Mock;

const V1 = "2026-12-01T10:00:00.000Z";
const V2 = "2026-12-01T11:00:00.000Z";
const SHOWN = {
  id: "inv-1",
  updatedAt: V1,
  status: "SENT",
  isOverdue: false,
  total: "20",
  balanceDue: "20",
  items: [{ id: "i-1", qty: 1, unitPrice: "20" }],
  customer: { id: "c-1", businessName: "Acme Foods" },
  sendState: { state: "never", lastSentAt: null, lastSentTo: null },
};
const stale = () => refusal(409, { code: API_ERROR_CODES.INVOICE_STALE });

let client: QueryClient;
beforeEach(() => {
  jest.clearAllMocks();
  post.mockReset();
  get.mockReset();
  client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
});
afterEach(() => client.clear());

type Send = { mutateAsync: (v: unknown) => Promise<unknown> };

describe.each([
  ["useSendInvoice", useSendInvoice, (shown: object) => shown, "/invoices/inv-1/send"],
  [
    "useSendInvoiceEmail",
    useSendInvoiceEmail,
    (shown: object) => ({ shown }),
    "/invoices/inv-1/send-email",
  ],
] as const)("%s sends what was shown (W-3455)", (_name, hook, vars, url) => {
  const send = async (shown: object) => {
    const useIt = hook as unknown as () => Send;
    const { result } = renderHook(() => useIt(), {
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });
    let error: unknown;
    await act(async () => {
      await result.current.mutateAsync(vars(shown)).catch((e) => (error = e));
    });
    return error;
  };
  const versions = () => post.mock.calls.map((c) => c[1].expectedUpdatedAt);
  const latest = (over: object) =>
    get.mockResolvedValue({ data: { ...SHOWN, updatedAt: V2, ...over } });
  const staleOnce = () => post.mockRejectedValueOnce(stale()).mockResolvedValue({ data: {} });

  it("posts the shown updatedAt", async () => {
    post.mockResolvedValue({ data: {} });
    expect(await send(SHOWN)).toBeUndefined();
    expect(post.mock.calls[0][0]).toBe(url);
    expect(versions()).toEqual([V1]);
    expect(get).not.toHaveBeenCalled();
  });

  it.each([
    ["the hourly overdue marking", { status: "OVERDUE", isOverdue: true }],
    ["a plain touch", {}],
  ])("stale after %s, nothing shown changed: goes with the latest version", async (_why, over) => {
    staleOnce();
    latest(over);
    expect(await send(SHOWN)).toBeUndefined();
    expect(get).toHaveBeenCalledWith("/invoices/inv-1");
    expect(versions()).toEqual([V1, V2]);
  });

  it("stale with a changed total: one post, rejects, the cache holds the latest", async () => {
    staleOnce();
    latest({ total: "15", balanceDue: "15" });
    expect(await send(SHOWN)).toMatchObject({ response: { status: 409 } });
    expect(versions()).toEqual([V1]);
    expect(client.getQueryData(["invoices", "inv-1"])).toMatchObject({
      updatedAt: V2,
      total: "15",
    });
  });

  it("stale twice: two posts, rejects, never a third", async () => {
    post.mockRejectedValue(stale());
    latest({});
    expect(await send(SHOWN)).toMatchObject({ response: { status: 409 } });
    expect(versions()).toEqual([V1, V2]);
  });

  it("stale and sent since it was shown: one post, rejects", async () => {
    staleOnce();
    latest({ sendState: { state: "unchanged", lastSentAt: V2, lastSentTo: "ap@acme.test" } });
    expect(await send(SHOWN)).toMatchObject({ response: { status: 409 } });
    expect(versions()).toEqual([V1]);
  });

  const sentAt = (lastSentAt: string) => ({
    state: "unchanged",
    lastSentAt,
    lastSentTo: "a@b.test",
  });
  const windowOf20 = { id: "inv-1", updatedAt: V1, total: 20, customerId: "c-1" };

  it.each([
    [
      "emailed before the window opened: goes",
      { sendState: sentAt("2026-12-01T09:00:00.000Z") },
      2,
    ],
    ["marked sent before the window opened: goes", { sentAt: "2026-12-01T09:00:00.000Z" }, 2],
    ["sent since (a lost answer): stops", { sendState: sentAt(V2) }, 1],
    ["marked sent since: stops", { sentAt: V2 }, 1],
    ["moved to another customer: stops", { customerId: "c-2" }, 1],
  ])("a window that knows no send, %s", async (_why, over, posts) => {
    staleOnce();
    get.mockResolvedValue({ data: { ...windowOf20, updatedAt: V2, ...over } });
    await send(windowOf20);
    expect(post).toHaveBeenCalledTimes(posts);
  });

  it("the page's own send, recorded a moment after its version: goes", async () => {
    const sendState = sentAt("2026-12-01T10:00:02.000Z");
    staleOnce();
    latest({ sendState, status: "OVERDUE" });
    await send({ ...SHOWN, sendState });
    expect(versions()).toEqual([V1, V2]);
  });

  it("stale with another terms label: one post", async () => {
    staleOnce();
    latest({ paymentTermsLabel: "Net 15" });
    await send({ ...SHOWN, paymentTermsLabel: "Net 30" });
    expect(versions()).toEqual([V1]);
  });

  it("another error: no read, one post", async () => {
    post.mockRejectedValue(refusal(500, { message: "boom" }));
    expect(await send(SHOWN)).toMatchObject({ response: { status: 500 } });
    expect(get).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["20", [V1, V2]],
    ["15", [V1]],
  ])("a window that shows only a total of 20, latest total %s", async (total, posted) => {
    staleOnce();
    get.mockResolvedValue({ data: { id: "inv-1", updatedAt: V2, total } });
    await send({ id: "inv-1", updatedAt: V1, total: 20 });
    expect(versions()).toEqual(posted);
  });

  it("no updatedAt: posts without a version", async () => {
    post.mockResolvedValue({ data: {} });
    await send({ id: "inv-1" });
    expect(versions()).toEqual([undefined]);
  });
});

describe("useSendInvoiceEmail names the last email the person was shown (W-3664)", () => {
  const LAST = "2026-12-01T09:00:00.000Z";
  const send = async (shown: object) => {
    const { result } = renderHook(() => useSendInvoiceEmail() as unknown as Send, {
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    });
    await act(async () => {
      await result.current.mutateAsync({ shown });
    });
    return post.mock.calls.map((c) => c[1].shownLastSentAt);
  };

  it.each([
    ["none", SHOWN, null],
    ["one", { ...SHOWN, sendState: { ...SHOWN.sendState, lastSentAt: LAST } }, LAST],
    ["a window that does not show it", { id: "inv-1", updatedAt: V1 }, undefined],
  ])("%s", async (_what, shown, posted) => {
    post.mockResolvedValue({ data: {} });
    expect(await send(shown)).toEqual([posted]);
  });

  it("the repeat after a stale answer still names what the person saw, not the newest", async () => {
    const shown = { ...SHOWN, sendState: { ...SHOWN.sendState, lastSentAt: LAST } };
    post.mockRejectedValueOnce(stale()).mockResolvedValue({ data: {} });
    get.mockResolvedValue({ data: { ...shown, updatedAt: V2 } });
    expect(await send(shown)).toEqual([LAST, LAST]);
  });
});
