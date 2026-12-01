import * as React from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { usePurchaseOrderPdf, useSendPurchaseOrder } from "./inventory";

/**
 * W-1477 S3b: Send to supplier posts `{ email: true, to }` to the S3a endpoint; Mark as sent keeps the bodyless post
 * (the API's unchanged "mark sent" path); Download PDF reads the signed URL from `GET .../pdf`.
 */
const post = jest.fn();
const get = jest.fn();
jest.mock("../api-client", () => ({
  apiClient: { post: (...a: unknown[]) => post(...a), get: (...a: unknown[]) => get(...a) },
}));

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
);

beforeEach(() => jest.clearAllMocks());

describe("useSendPurchaseOrder", () => {
  it("Send to supplier posts the email body with the chosen address", async () => {
    post.mockResolvedValue({ data: { id: "po-1", status: "SENT", sentTo: "orders@acme.test" } });
    const { result } = renderHook(() => useSendPurchaseOrder(), { wrapper });
    await act(async () => {
      result.current.mutate({ id: "po-1", email: true, to: "orders@acme.test" });
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(post).toHaveBeenCalledWith("/inventory/purchase-orders/po-1/send", {
      email: true,
      to: "orders@acme.test",
    });
    expect(result.current.data).toMatchObject({ sentTo: "orders@acme.test" });
  });

  it("Mark as sent posts no body, so the API only marks the PO sent", async () => {
    post.mockResolvedValue({ data: { id: "po-1", status: "SENT" } });
    const { result } = renderHook(() => useSendPurchaseOrder(), { wrapper });
    await act(async () => {
      result.current.mutate({ id: "po-1" });
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(post).toHaveBeenCalledWith("/inventory/purchase-orders/po-1/send", undefined);
  });
});

describe("usePurchaseOrderPdf", () => {
  it("returns the signed URL of the PO's PDF", async () => {
    get.mockResolvedValue({ data: { url: "https://files.example/po.pdf" } });
    const { result } = renderHook(() => usePurchaseOrderPdf(), { wrapper });
    let url: string | undefined;
    await act(async () => {
      url = await result.current.mutateAsync("po-1");
    });
    expect(get).toHaveBeenCalledWith("/inventory/purchase-orders/po-1/pdf");
    expect(url).toBe("https://files.example/po.pdf");
  });
});
