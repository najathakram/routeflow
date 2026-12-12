import * as React from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider, useMutation, type QueryClient } from "@tanstack/react-query";
import { API_ERROR_CODES } from "@routeflow/types";
import { queryClientWithGlobalErrorToast, refusal } from "@/test-utils/global-error-toast";
import { handleMutationError } from "./mutation-error-toast";
import { READ_ONLY_SENTENCE } from "./read-only-copy";
import { ownedErrorToast, readOnlyToastShown } from "./read-only-refusal";
import { resetReadOnlyRefusedForTests } from "./read-only-gate";

/**
 * W-1960: if building the read-only toast throws AFTER the error was stamped, the owning page stays quiet and the
 * user sees no toast at all. The handler stamps only after a toast call returned, and falls back to a fixed
 * warning (never the 403's text) when the composed copy cannot be built.
 */
jest.mock("./read-only-copy", () => ({
  ...jest.requireActual("./read-only-copy"),
  readOnlyCopyForView: () => {
    throw new Error("copy boom");
  },
}));

const READ_ONLY = () =>
  refusal(403, {
    code: API_ERROR_CODES.READ_ONLY,
    reason: "trial_expired",
    message: "RAW 403 TEXT",
  });

/** The mutation has settled AND the observer's per-call onError (run microtasks later) has run. */
const settled = async (queryClient: QueryClient) => {
  await waitFor(() => expect(queryClient.isMutating()).toBe(0));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

beforeEach(() => {
  jest.clearAllMocks();
  resetReadOnlyRefusedForTests();
});

describe("a READ_ONLY toast whose copy cannot be built (W-1960)", () => {
  it("toasts one fixed warning, never the server text, and stamps the error", () => {
    const toast = jest.fn();
    const err = READ_ONLY();
    expect(() => handleMutationError(err, undefined, toast, { push: jest.fn() })).not.toThrow();
    expect(toast).toHaveBeenCalledTimes(1);
    const opts = toast.mock.calls[0][0];
    expect(opts.variant).toBe("warning");
    expect(opts.title).toBe(READ_ONLY_SENTENCE);
    expect(JSON.stringify(opts)).not.toContain("RAW 403 TEXT");
    expect(readOnlyToastShown(err)).toBe(true);
  });

  it("does not stamp when the toast call itself throws (the page then toasts, loud not silent)", () => {
    const toast = jest.fn(() => {
      throw new Error("toast boom");
    });
    const err = READ_ONLY();
    expect(() => handleMutationError(err, undefined, toast, { push: jest.fn() })).not.toThrow();
    expect(readOnlyToastShown(err)).toBe(false);
  });

  it("runtime: global + page toast exactly once in total after the mutation settles", async () => {
    const global = jest.fn();
    const page = jest.fn();
    const qc = queryClientWithGlobalErrorToast(global);
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(
      () =>
        useMutation<unknown, Error, void>({
          mutationFn: () => Promise.reject(READ_ONLY()),
          onError: (err) => ownedErrorToast(page, err, () => ({ title: "own", variant: "error" })),
        }),
      { wrapper },
    );
    await act(async () => {
      result.current.mutate();
    });
    await waitFor(() => expect(result.current.isError).toBe(true));
    await settled(qc);
    expect(global.mock.calls.length + page.mock.calls.length).toBe(1);
    const all = [...global.mock.calls, ...page.mock.calls].map((c) => c[0]);
    expect(all[0]).toMatchObject({ variant: "warning" });
    expect(JSON.stringify(all)).not.toContain("RAW 403 TEXT");
  });
});
