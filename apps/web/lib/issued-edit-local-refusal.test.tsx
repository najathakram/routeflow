import * as React from "react";
import { renderHook, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { isIssuedEditLocalRefusal } from "./issued-edit-local-refusal";
import { useUpdateInvoice } from "./api/invoices";
import { useInvoiceEditPreview } from "./api/invoice-issued-edit";

jest.mock("./api-client", () => ({
  apiClient: { patch: jest.fn(), post: jest.fn() },
}));

const refusal = (code: string, status = 409) => ({ response: { status, data: { code } } });

describe("issued-edit refusals the screen words itself (IF-2.13)", () => {
  it("covers the four codes the review step handles, and nothing else", () => {
    for (const c of [
      "INVOICE_EDIT_REFUSED",
      "INVOICE_TOTAL_BELOW_PAID",
      "FILED_PERIOD_LOCKED",
      "INVOICE_STALE",
    ]) {
      expect(isIssuedEditLocalRefusal(refusal(c))).toBe(true);
    }
    expect(isIssuedEditLocalRefusal(refusal("SOMETHING_ELSE"))).toBe(false);
    expect(isIssuedEditLocalRefusal(refusal("INVOICE_STALE", 500))).toBe(false);
    expect(isIssuedEditLocalRefusal(null)).toBe(false);
  });

  it("W-3353: a refusal that carries the choice is the review's own, whatever its code", () => {
    const err = refusal("ORDER_EDIT_WOULD_OVERPAY");
    expect(isIssuedEditLocalRefusal(err)).toBe(false);
    Object.assign(err.response.data, { paid: 100, projectedTotal: 80, choices: { credit: 20 } });
    expect(isIssuedEditLocalRefusal(err)).toBe(true);
  });

  it("the save and the preview keep the app-wide toast off for them", async () => {
    const qc = new QueryClient();
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const save = renderHook(() => useUpdateInvoice(), { wrapper });
    const preview = renderHook(() => useInvoiceEditPreview(), { wrapper });
    await act(async () => {
      save.result.current.mutate({ id: "i1", items: [] } as any);
      preview.result.current.mutate({ id: "i1", items: [] } as any);
    });
    const metas = qc
      .getMutationCache()
      .getAll()
      .map((m) => m.options.meta);
    expect(metas).toHaveLength(2);
    for (const m of metas) expect(m?.localErrorToast).toBe(isIssuedEditLocalRefusal);
  });
});
