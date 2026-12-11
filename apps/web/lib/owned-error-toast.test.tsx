import * as React from "react";
import { act, renderHook } from "@testing-library/react";
import { QueryClientProvider, useMutation } from "@tanstack/react-query";
import { API_ERROR_CODES } from "@routeflow/types";
import { queryClientWithGlobalErrorToast, refusal } from "@/test-utils/global-error-toast";
import { useDeleteInvoicePayment } from "@/lib/api/invoices";
import { apiClient } from "@/lib/api-client";
import { ownedErrorLine, ownedErrorToast, readOnlyToastShown } from "@/lib/read-only-refusal";
import { resetReadOnlyRefusedForTests } from "@/lib/read-only-gate";

jest.mock("@/lib/api-client", () => ({
  apiClient: { delete: jest.fn(), post: jest.fn(), patch: jest.fn(), get: jest.fn() },
}));

/**
 * W-1942b: the stamp seam. The REAL app-wide handler runs through a QueryClient with the app's MutationCache config;
 * on each of the three TanStack callback paths the page callback sees `readOnlyToastShown(err)` true and the global
 * toast ALREADY called once (proof the stamp comes first). `global` is the app-wide toast, `page` the page's own.
 */
const READ_ONLY = () => refusal(403, { code: API_ERROR_CODES.READ_ONLY, reason: "trial_expired" });
const VARS = { invoiceId: "inv-1", paymentId: "pay-1" };

function setup() {
  const global = jest.fn();
  const page = jest.fn();
  const qc = queryClientWithGlobalErrorToast(global);
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  return { global, page, wrapper };
}

beforeEach(() => {
  jest.clearAllMocks();
  resetReadOnlyRefusedForTests();
});

describe("a READ_ONLY refusal is toasted once, by the global handler", () => {
  it("per-call onError: stamped, global already toasted once", async () => {
    const { global, page, wrapper } = setup();
    (apiClient.delete as jest.Mock).mockRejectedValue(READ_ONLY());
    const { result } = renderHook(() => useDeleteInvoicePayment(), { wrapper });
    const seen: boolean[] = [];
    await act(async () => {
      result.current.mutate(VARS, {
        onError: (err) => {
          seen.push(readOnlyToastShown(err) && global.mock.calls.length === 1);
          ownedErrorToast(page, err, () => ({ title: "own", variant: "error" }));
        },
      });
    });
    expect(seen).toEqual([true]);
    expect(global).toHaveBeenCalledTimes(1);
    expect(page).not.toHaveBeenCalled();
  });

  it("hook onError: stamped, global already toasted once", async () => {
    const { global, page, wrapper } = setup();
    const seen: boolean[] = [];
    const { result } = renderHook(
      () =>
        useMutation<unknown, Error, void>({
          mutationFn: () => Promise.reject(READ_ONLY()),
          onError: (err) => {
            seen.push(readOnlyToastShown(err) && global.mock.calls.length === 1);
            ownedErrorToast(page, err, () => ({ title: "own", variant: "error" }));
          },
        }),
      { wrapper },
    );
    await act(async () => {
      result.current.mutate();
    });
    expect(seen).toEqual([true]);
    expect(global).toHaveBeenCalledTimes(1);
    expect(page).not.toHaveBeenCalled();
  });

  it("mutateAsync().catch: stamped, global already toasted once", async () => {
    const { global, page, wrapper } = setup();
    (apiClient.delete as jest.Mock).mockRejectedValue(READ_ONLY());
    const { result } = renderHook(() => useDeleteInvoicePayment(), { wrapper });
    const seen: boolean[] = [];
    let line: string | null = "unset";
    await act(async () => {
      await result.current.mutateAsync(VARS).catch((err) => {
        seen.push(readOnlyToastShown(err) && global.mock.calls.length === 1);
        ownedErrorToast(page, err, () => ({ title: "own", variant: "error" }));
        line = ownedErrorLine(err, () => "own line");
      });
    });
    expect(seen).toEqual([true]);
    expect(line).toBeNull();
    expect(global).toHaveBeenCalledTimes(1);
    expect(page).not.toHaveBeenCalled();
  });
});

describe("the cases the stamp must not swallow", () => {
  it("an unstamped raw-write READ_ONLY gets exactly one shared warning and one shared line", () => {
    const page = jest.fn();
    const err = READ_ONLY();
    expect(readOnlyToastShown(err)).toBe(false);
    ownedErrorToast(page, err, () => ({ title: "own", variant: "error" }));
    expect(page).toHaveBeenCalledTimes(1);
    expect(page.mock.calls[0][0]).toMatchObject({ variant: "warning" });
    expect(ownedErrorLine(READ_ONLY(), () => "own line")).toEqual(expect.any(String));
    expect(ownedErrorLine(READ_ONLY(), () => "own line")).not.toBe("own line");
  });

  it("a 409 and a non-READ_ONLY 403 are not quieted: the page toasts, unstamped", async () => {
    for (const err of [
      refusal(409, { code: "SOMETHING_ELSE" }),
      refusal(403, { code: "ADDON_GATE" }),
    ]) {
      const { global, page, wrapper } = setup();
      (apiClient.delete as jest.Mock).mockRejectedValue(err);
      const { result } = renderHook(() => useDeleteInvoicePayment(), { wrapper });
      await act(async () => {
        await result.current.mutateAsync(VARS).catch((e) => {
          expect(readOnlyToastShown(e)).toBe(false);
          ownedErrorToast(page, e, () => ({ title: "own", variant: "error" }));
          expect(ownedErrorLine(e, () => "own line")).toBe("own line");
        });
      });
      expect(page).toHaveBeenCalledTimes(1);
      expect(page).toHaveBeenCalledWith({ title: "own", variant: "error" });
      expect(global).not.toHaveBeenCalled();
    }
  });
});
