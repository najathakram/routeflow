import * as React from "react";
import fs from "node:fs";
import path from "node:path";
import { renderHook, waitFor as waitForHook } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { API_ERROR_CODES } from "@routeflow/types";
import { queryClientWithGlobalErrorToast, refusal } from "@/test-utils/global-error-toast";
import { useVoidInvoice } from "@/lib/api/invoices";
import { voidFailureToast } from "./invoice-void-copy";
import { LIVE_RETURN_VOID_COPY } from "./live-return-credit-copy";

/**
 * B1664 (walked by r2-a on the stack, INV-2026-0116): a refused invoice void showed TWO red toasts and neither had "View
 * return". The page words every void failure itself (handleVoid.onError), so the app-wide mutation handler must stay off
 * for this mutation, and that one toast carries the "View return" action. This runs the REAL hook and the REAL
 * `handleMutationError`; the page's own test cannot see a second toast.
 */
const mockGlobalToast = jest.fn(); // the app-wide MutationCache handler
const post = jest.fn();

jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { post: (...a: unknown[]) => post(...a) },
}));

const LIVE_RETURN_409 = () =>
  refusal(409, {
    code: API_ERROR_CODES.INVOICE_HAS_LIVE_RETURN_CREDIT,
    message: "RAW SERVER TEXT",
    returnId: "ret-1",
  });

function runHook(options?: { localErrorToast?: boolean }) {
  const queryClient = queryClientWithGlobalErrorToast(mockGlobalToast);
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return renderHook(
    () =>
      (useVoidInvoice as (o?: { localErrorToast?: boolean }) => ReturnType<typeof useVoidInvoice>)(
        options,
      ),
    { wrapper },
  );
}

describe("B1664 invoice void: one toast per refusal, with View return", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    post.mockRejectedValue(LIVE_RETURN_409());
  });

  it("with localErrorToast the app-wide handler stays off; the default leaves it on", async () => {
    const quiet = runHook({ localErrorToast: true });
    quiet.result.current.mutate({ id: "inv-1" });
    await waitForHook(() => expect(quiet.result.current.isError).toBe(true));
    expect(mockGlobalToast).not.toHaveBeenCalled();

    const loud = runHook();
    loud.result.current.mutate({ id: "inv-1" });
    await waitForHook(() => expect(loud.result.current.isError).toBe(true));
    expect(mockGlobalToast).toHaveBeenCalled();
  });

  it("the invoice page opts its void out of the app-wide toast and toasts through voidFailureToast", () => {
    const page = fs.readFileSync(
      path.resolve(__dirname, "..", "app/(dashboard)/invoices/[id]/page.tsx"),
      "utf8",
    );
    expect(page).toContain("useVoidInvoice({ localErrorToast: true })");
    expect(page).toMatch(/ownedErrorToast\(toast, err, \(\) => voidFailureToast\(err,/);
    // A bare toast(voidFailureToast(...)) next to the owned one would be a second toast.
    expect(page).not.toMatch(/\btoast\(voidFailureToast\(/);
  });

  it("the page source has exactly ONE voidFailureToast( call, inside ownedErrorToast (multi-line and spread forms caught)", () => {
    const oneOwnedCall = (src: string): boolean =>
      (src.match(/\bvoidFailureToast\(/g) ?? []).length === 1 &&
      /ownedErrorToast\(toast, err, \(\) => voidFailureToast\(err,/.test(src);
    // the regex itself: a second toast across several lines, or spread into an object, must fail it
    const owned = "ownedErrorToast(toast, err, () => voidFailureToast(err, go));";
    expect(oneOwnedCall(`import { voidFailureToast } from "x";\n${owned}`)).toBe(true);
    expect(oneOwnedCall(`${owned}\ntoast(\n  voidFailureToast(err, go),\n);`)).toBe(false);
    expect(oneOwnedCall(`${owned}\ntoast({ ...voidFailureToast(err, go), x: 1 });`)).toBe(false);
    expect(oneOwnedCall(`toast(\n  voidFailureToast(err, go),\n);`)).toBe(false);
    const page = fs.readFileSync(
      path.resolve(__dirname, "..", "app/(dashboard)/invoices/[id]/page.tsx"),
      "utf8",
    );
    expect(oneOwnedCall(page)).toBe(true);
  });

  it("the one toast says the fixed sentence (never the server text) and carries View return", () => {
    const open = jest.fn();
    const props = voidFailureToast(LIVE_RETURN_409(), open);
    expect(props).toMatchObject({
      title: "Couldn't void this invoice",
      description: LIVE_RETURN_VOID_COPY,
      variant: "error",
    });
    expect(JSON.stringify(props)).not.toContain("RAW SERVER TEXT");
    expect(props.action?.label).toBe("View return");
    props.action?.onClick();
    expect(open).toHaveBeenCalledWith("/returns/ret-1");
  });

  it("any other void refusal has no action", () => {
    const props = voidFailureToast(
      refusal(409, { code: "SOMETHING_ELSE", message: "x" }),
      jest.fn(),
    );
    expect(props.action).toBeUndefined();
    expect(props.title).toBe("Couldn't void this invoice");
  });
});
