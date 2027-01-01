import * as fs from "fs";
import * as path from "path";

/**
 * STRUCTURAL PIN (W-2529: one failure, one toast). Each caller below toasts its hook's error itself, so the hook
 * must turn the app-wide toast off. A named list, not a scan of every hook: add a pair when you fix one.
 */
const WEB_ROOT = path.resolve(__dirname, "..");
const read = (f: string) => fs.readFileSync(path.join(WEB_ROOT, f), "utf8");

const META = "meta: { localErrorToast: true }";

/** [hook, its lib/api file, the caller that toasts] */
const PAIRS: [string, string, string][] = [
  ["useUpdateInvoiceTerms", "invoices", "app/(dashboard)/invoices/[id]/page.tsx"],
  ["useRevertEstimateToDraft", "estimates", "app/(dashboard)/estimates/[id]/page.tsx"],
  ["useRevertVendorBillToDraft", "vendor-bills", "app/(dashboard)/vendor-bills/[id]/page.tsx"],
  [
    "useCancelPurchaseOrder",
    "inventory",
    "app/(dashboard)/purchase-orders/[id]/PurchaseOrderDetail.tsx",
  ],
  [
    "useReopenPurchaseOrder",
    "inventory",
    "app/(dashboard)/purchase-orders/[id]/PurchaseOrderDetail.tsx",
  ],
  ["useLockRegulatedFiling", "tracked-categories", "components/RegulatedFilingsTable.tsx"],
  ["useApplyCreditNote", "credit-notes", "app/(dashboard)/credit-notes/[id]/page.tsx"],
  [
    "useUpdateCreditNote",
    "credit-notes",
    "app/(dashboard)/credit-notes/[id]/_components/EditCreditNoteModal.tsx",
  ],
  [
    "useReissueCreditNote",
    "credit-notes",
    "app/(dashboard)/credit-notes/[id]/_components/EditCreditNoteModal.tsx",
  ],
  [
    "useVoidWithReversal",
    "credit-notes",
    "app/(dashboard)/credit-notes/[id]/_components/VoidCreditNoteDialog.tsx",
  ],
  ["useDeleteExpense", "finance", "app/(dashboard)/vendor-bills/page.tsx"],
  ["useBatchUpdateExpenseStatus", "finance", "app/(dashboard)/vendor-bills/page.tsx"],
  ["useUploadExpenseReceipt", "finance", "app/(dashboard)/vendor-bills/page.tsx"],
  ["useDeleteExpenseReceipt", "finance", "app/(dashboard)/vendor-bills/page.tsx"],
  ["useExtractExpenseItems", "finance", "app/(dashboard)/vendor-bills/page.tsx"],
  ["useExportPayments", "invoices", "app/(dashboard)/finance/payments/page.tsx"],
];

describe("W-2529 pin: a hook whose caller toasts its own error turns the app-wide toast off", () => {
  it.each(PAIRS)("%s (lib/api/%s)", (hook, file, caller) => {
    const source = read(`lib/api/${file}.ts`);
    const start = source.indexOf(`export function ${hook}(`);
    expect(start).toBeGreaterThanOrEqual(0);
    const end = source.indexOf("\nexport ", start + 1);
    expect(source.slice(start, end < 0 ? undefined : end)).toContain(META);
    expect(read(caller)).toContain(`${hook}()`);
  });

  // Other callers of these two hooks show no message of their own, so the caller passes the opt-out.
  it.each([
    ["useUploadPaymentImage", "app/(dashboard)/finance/payments/page.tsx"],
    ["useUploadPaymentImage", "components/CustomerRecordPaymentModal.tsx"],
    ["useGetExpenseReceiptUrl", "app/(dashboard)/vendor-bills/page.tsx"],
  ])("%s is opted out by %s", (hook, caller) => {
    expect(read(caller)).toContain(`${hook}({ localErrorToast: true })`);
  });
});
