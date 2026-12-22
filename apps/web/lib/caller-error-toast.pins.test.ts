import * as fs from "fs";
import * as path from "path";

/**
 * STRUCTURAL PIN (W-2529: one failure, one toast). Each caller below toasts its hook's error itself, so the hook
 * must turn the app-wide toast off. A named list, not a scan of every hook: add a pair when you fix one.
 */
const WEB_ROOT = path.resolve(__dirname, "..");
const read = (f: string) => fs.readFileSync(path.join(WEB_ROOT, f), "utf8");

const ALWAYS = "meta: { localErrorToast: true }";
const BY_OPTION = "meta: options?.localErrorToast ?";
const OPT_IN = "{ localErrorToast: true }";
const INVOICE_PAGE = "app/(dashboard)/invoices/[id]/page.tsx";

/** [hook, its lib/api file, the meta it declares, the caller, what the caller passes] */
const PAIRS: [string, string, string, string, string][] = [
  ["useSendInvoice", "invoices", BY_OPTION, INVOICE_PAGE, OPT_IN],
  ["useSendInvoiceEmail", "invoices", BY_OPTION, INVOICE_PAGE, OPT_IN],
  ["useUpdateInvoiceTerms", "invoices", ALWAYS, INVOICE_PAGE, ""],
  ["useRevertEstimateToDraft", "estimates", ALWAYS, "app/(dashboard)/estimates/[id]/page.tsx", ""],
  [
    "useRevertVendorBillToDraft",
    "vendor-bills",
    ALWAYS,
    "app/(dashboard)/vendor-bills/[id]/page.tsx",
    "",
  ],
  [
    "useCancelPurchaseOrder",
    "inventory",
    ALWAYS,
    "app/(dashboard)/purchase-orders/[id]/PurchaseOrderDetail.tsx",
    "",
  ],
  [
    "useLockRegulatedFiling",
    "tracked-categories",
    ALWAYS,
    "components/RegulatedFilingsTable.tsx",
    "",
  ],
];

describe("W-2529 pin: a hook whose caller toasts its own error turns the app-wide toast off", () => {
  it.each(PAIRS)("%s (lib/api/%s)", (hook, file, meta, caller, args) => {
    const source = read(`lib/api/${file}.ts`);
    const start = source.indexOf(`export function ${hook}(`);
    expect(start).toBeGreaterThanOrEqual(0);
    const end = source.indexOf("\nexport ", start + 1);
    expect(source.slice(start, end < 0 ? undefined : end)).toContain(meta);
    expect(read(caller)).toContain(`${hook}(${args})`);
  });
});
