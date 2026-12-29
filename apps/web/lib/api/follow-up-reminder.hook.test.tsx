import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useInvoice, useSendInvoiceReminder } from "./invoices";
import { invoiceStatusView } from "../invoice-status-display";

const mockPost = jest.fn();
const mockGet = jest.fn();
jest.mock("../api-client", () => ({
  apiClient: { get: (...a: unknown[]) => mockGet(...a), post: (...a: unknown[]) => mockPost(...a) },
}));

/** W-1493 PR-2: a sent reminder writes a contact on the server, so the open Follow up list must re-read. */
describe("useSendInvoiceReminder", () => {
  it("success invalidates the follow-up worklist", async () => {
    mockPost.mockResolvedValue({ data: { success: true, sentTo: "a@acme.test" } });
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const refresh = jest.spyOn(client, "invalidateQueries");
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useSendInvoiceReminder(), { wrapper });
    act(() => result.current.mutate({ id: "inv-1" }));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(refresh).toHaveBeenCalledWith({ queryKey: ["collections"] });
  });

  /** W-3600: the server now has the email on record, so the open invoice must be read again. */
  it.each([
    ["sent", true, "Sent"],
    ["failed", false, "Issued"],
  ])("a %s reminder leaves the open invoice reading right", async (_, ok, word) => {
    let emailed = false;
    mockGet.mockImplementation(async () => ({ data: { status: "SENT", emailed } }));
    mockPost.mockImplementation(async () => {
      if (!ok) throw new Error("no mail");
      emailed = true;
      return { data: { success: true, sentTo: "a@acme.test" } };
    });
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(
      () => ({ invoice: useInvoice("inv-1"), send: useSendInvoiceReminder() }),
      { wrapper },
    );
    const label = () => {
      const i = result.current.invoice.data as { status: string; emailed: boolean } | undefined;
      return i && invoiceStatusView(i.status, null, { emailed: i.emailed }).label;
    };
    await waitFor(() => expect(label()).toBe("Issued"));
    act(() => result.current.send.mutate({ id: "inv-1" }));
    await waitFor(() =>
      expect(result.current.send.isIdle || result.current.send.isPending).toBe(false),
    );
    await waitFor(() => expect(label()).toBe(word));
  });
});
