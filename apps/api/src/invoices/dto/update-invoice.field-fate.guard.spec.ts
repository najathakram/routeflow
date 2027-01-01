import * as fs from "fs";
import * as path from "path";
import { getMetadataStorage } from "class-validator";
import { UpdateInvoiceDto } from "./update-invoice.dto";

/**
 * W-1850 (G4): the class "a field the PATCH body accepts that the save never writes". The save once dropped `customerId`
 * and ignored `send` without a word. Every key `UpdateInvoiceDto` allows now has a stated fate, so a field added to
 * `CreateInvoiceDto` (which this DTO inherits) fails the build until someone says what the save does with it.
 *
 *  - written: the save stores it (header columns and the item rewrite).
 *  - control: read by the save as a token, an acknowledgement or a switch; never a column.
 *  - echoed: accepted so an old client's echo does not 400; the save never writes it (the shipment PATCH owns it).
 *  - refused-if-changed: a different value is a coded 400 (`assertNoCustomerChangeInEdit`), the stored one is a no-op.
 */
type Fate = "written" | "control" | "echoed" | "refused-if-changed";
export const INVOICE_PATCH_FIELD_FATE: Readonly<Record<string, Fate>> = {
  acceptLineTotal: "control",
  customerId: "refused-if-changed",
  depositDueDate: "written",
  depositPercent: "written",
  discount: "written",
  dueDate: "written",
  expectedOrderRevisionNumber: "control",
  expectedUpdatedAt: "control",
  issueDate: "written",
  items: "written",
  notes: "written",
  paidCut: "control",
  paymentTermsLabel: "written",
  referenceNumber: "written",
  restrictionOverrides: "control",
  revisionReason: "control",
  shippedLines: "control",
  shippingCarrier: "echoed",
  shippingFee: "written",
  shippingTrackingNumber: "echoed",
  subject: "written",
  terms: "written",
  warningHash: "control",
};

describe("W-1850 G4: every key the invoice PATCH body allows has a fate", () => {
  it("every UpdateInvoiceDto key has a fate, and no fate names a key the DTO no longer has", () => {
    const keys = [
      ...new Set(
        getMetadataStorage()
          .getTargetValidationMetadatas(UpdateInvoiceDto, "", false, false)
          .map((m) => m.propertyName),
      ),
    ].sort();
    expect(keys).toEqual(Object.keys(INVOICE_PATCH_FIELD_FATE).sort());
  });

  it("`send` is not an allowed key (F4b): it was accepted and never read", () => {
    expect(Object.keys(INVOICE_PATCH_FIELD_FATE)).not.toContain("send");
  });
});

/**
 * The writers of an EXISTING invoice's customer: `invoice.update` / `updateMany` whose `data` names `customerId`.
 * Pinned to two files, so a third writer cannot appear without this census (and its owner) noticing.
 */
describe("W-1850 G4: the writers of Invoice.customerId on an existing invoice", () => {
  const SRC = path.join(__dirname, "..", "..");
  const walk = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) return e.name === "node_modules" ? [] : walk(p);
      return /\.ts$/.test(e.name) && !/\.(spec|test)\.ts$/.test(e.name) ? [p] : [];
    });
  const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  /** The text of the `{ ... }` that opens at `from`, braces balanced. */
  const block = (s: string, from: number) => {
    let depth = 0;
    for (let i = from; i < s.length; i += 1) {
      if (s[i] === "{") depth += 1;
      if (s[i] === "}" && --depth === 0) return s.slice(from, i + 1);
    }
    return s.slice(from);
  };

  it("exactly invoice-customer-move.ts and customers.service.ts (mergeCustomers)", () => {
    const hits = walk(SRC)
      .filter((f) => {
        const src = strip(fs.readFileSync(f, "utf8"));
        return [...src.matchAll(/\binvoice\.(?:update|updateMany)\(\s*(?=\{)/g)].some((m) => {
          const call = block(src, m.index! + m[0].length);
          const data = call.match(/\bdata:\s*(?=\{)/);
          return data ? /\bcustomerId\b/.test(block(call, data.index! + data[0].length)) : false;
        });
      })
      .map((f) => path.relative(SRC, f).split(path.sep).join("/"))
      .sort();
    expect(hits).toEqual(["customers/customers.service.ts", "invoices/invoice-customer-move.ts"]);
  });
});
