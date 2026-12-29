import * as React from "react";
import fs from "node:fs";
import path from "node:path";
import { renderHook, waitFor as waitForHook } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { API_ERROR_CODES } from "@routeflow/types";
import { queryClientWithGlobalErrorToast, refusal } from "@/test-utils/global-error-toast";
import { useSendInvoice, useSendInvoiceEmail } from "@/lib/api/invoices";
import { usePickupComplete } from "@/lib/api/counter-sale";
import { invoicePageExplainsSendError, isSendOutOfStep } from "./invoice-send-refusal";

/**
 * B1659 PR-A (r2-a's BETA FAIL at 3c887ed050): a clerk-facing out-of-step refusal must be ONE message, in the surface's
 * own words. Send on the invoice page and the pickup dialog each word the refusal themselves, so the app-wide handler's
 * generic "Open the invoice and update it from the order" must stay quiet for this code there, and stay on for every other
 * error. This runs the REAL hooks and the REAL `handleMutationError`; a page test with a mocked hook cannot see a second toast.
 */
const mockGlobalToast = jest.fn(); // the app-wide MutationCache handler
const post = jest.fn();

jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { post: (...a: unknown[]) => post(...a), get: jest.fn() },
}));

const OUT_OF_STEP = () =>
  refusal(409, {
    code: API_ERROR_CODES.ORDER_INVOICES_NEED_REVIEW,
    message: "This invoice doesn't match its order, so it can't be sent.",
    invoiceId: "inv-1",
  });
const OTHER = () => refusal(500, { message: "boom" });

function wrapperFor() {
  const queryClient = queryClientWithGlobalErrorToast(mockGlobalToast);
  const Wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return Wrapper;
}

type SendLike = { mutate: (v: unknown) => void; isError: boolean };

describe("B1659: an out-of-step refusal is one message on send and on pickup", () => {
  beforeEach(() => jest.clearAllMocks());

  it("isSendOutOfStep matches only the ORDER_INVOICES_NEED_REVIEW code", () => {
    expect(isSendOutOfStep(OUT_OF_STEP())).toBe(true);
    expect(isSendOutOfStep(OTHER())).toBe(false);
    expect(isSendOutOfStep(null)).toBe(false);
    expect(isSendOutOfStep(new Error("x"))).toBe(false);
  });

  it.each([
    ["useSendInvoice", () => useSendInvoice({ localErrorToast: isSendOutOfStep }), { id: "inv-1" }],
    [
      "useSendInvoiceEmail",
      () => useSendInvoiceEmail({ localErrorToast: isSendOutOfStep }),
      { shown: { id: "inv-1" } },
    ],
  ] as const)(
    "%s: the generic toast stays quiet for the refusal, loud for anything else",
    async (_name, hook, variables) => {
      const useIt = hook as unknown as () => SendLike;
      post.mockRejectedValueOnce(OUT_OF_STEP());
      const refused = renderHook(useIt, { wrapper: wrapperFor() });
      refused.result.current.mutate(variables);
      await waitForHook(() => expect(refused.result.current.isError).toBe(true));
      expect(mockGlobalToast).not.toHaveBeenCalled();

      post.mockRejectedValueOnce(OTHER());
      const other = renderHook(useIt, { wrapper: wrapperFor() });
      other.result.current.mutate(variables);
      await waitForHook(() => expect(other.result.current.isError).toBe(true));
      expect(mockGlobalToast).toHaveBeenCalledTimes(1);
    },
  );

  it("the pickup dialog's own copy owns the refusal: the app-wide toast stays quiet (it showed twice at 3c887ed050)", async () => {
    post.mockRejectedValueOnce(OUT_OF_STEP());
    const { result } = renderHook(() => usePickupComplete("ord-1"), { wrapper: wrapperFor() });
    result.current.mutate({
      body: {} as never,
      idempotencyKey: "k-1",
    });
    await waitForHook(() => expect(result.current.isError).toBe(true));
    expect(mockGlobalToast).not.toHaveBeenCalled();
  });

  it("the invoice page opts both send mutations in with the page's shared send predicate (never a bare `true`)", () => {
    const page = fs.readFileSync(
      path.resolve(__dirname, "..", "app/(dashboard)/invoices/[id]/page.tsx"),
      "utf8",
    );
    expect(page).toContain("const claimsSendError = useSendErrorClaim();");
    expect(page).toContain("useSendInvoice({ localErrorToast: claimsSendError })");
    expect(page).toContain("useSendInvoiceEmail({ localErrorToast: claimsSendError })");
    expect(invoicePageExplainsSendError(OUT_OF_STEP())).toBe(true);
    expect(invoicePageExplainsSendError(OTHER())).toBe(false);
  });
});
