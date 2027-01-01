/**
 * W-1504 R14 (PR-6): the delete inventory of the posted money records. Every `.delete(` / `.deleteMany(` on
 * `Invoice`, `InvoicePayment`, `AdvancePayment`, `CreditNote`, `VendorBill`, `BillPayment`, `SupplierCredit`,
 * `StockMovement`, `StockLot`, `InvoiceWriteOffEvent`, `CounterDayClose` and `CustomerRefund` in `apps/api/src`
 * is listed here with its class, so a NEW delete path for a posted record fails the build until someone classes it.
 *
 * Classes: TEARDOWN-UNPOSTED (deletes a record that was never posted, or refuses a posted one first),
 * UNAPPLY (undoes an application of money), DERIVED (a derived row that is rebuilt), TENANT-WIPE (whole-tenant reset),
 * CONVERT-PENDING (still deletes a posted record; a later item turns it into a void).
 *
 * Count is exact per file and model, so it only shrinks: lowering a row is part of the PR that removes the site.
 * `*.spec.ts`, `*.test.ts`, `testing/` and `scripts/` are not scanned (scripts are pinned by the per-model specs:
 * `invoice-delete-sites.pin.spec.ts`, `payment-delete-inventory.spec.ts`). The probe at the end proves the
 * scanner sees each call shape (L-377).
 */
import * as fs from "fs";
import * as path from "path";

const SRC = path.resolve(__dirname, "..");

const MODELS = [
  "invoice",
  "invoicePayment",
  "advancePayment",
  "creditNote",
  "vendorBill",
  "billPayment",
  "supplierCredit",
  "stockMovement",
  "stockLot",
  "invoiceWriteOffEvent",
  "counterDayClose",
  "customerRefund",
] as const;

type Cls = "TEARDOWN-UNPOSTED" | "UNAPPLY" | "DERIVED" | "TENANT-WIPE" | "CONVERT-PENDING";
interface Entry {
  model: (typeof MODELS)[number];
  count: number;
  cls: Cls;
  why: string;
}

/** file (relative to apps/api/src) -> its sites. */
const INVENTORY: Record<string, Entry[]> = {
  "invoices/invoices.service.ts": [
    {
      model: "invoice",
      count: 1,
      cls: "TEARDOWN-UNPOSTED",
      why: "deleteInvoice: DRAFT only, an issued invoice is 409 INVOICE_ISSUED_USE_VOID (W-1504 R15)",
    },
  ],
  "orders/order-invoice-delete.ts": [
    {
      model: "invoice",
      count: 1,
      cls: "CONVERT-PENDING",
      why: "order delete tears down the order's invoices (refused only for outside money); an unpaid issued invoice still goes. A later item turns this into a void",
    },
  ],
  "customers/customer-delete-preflight.ts": [
    {
      model: "invoice",
      count: 1,
      cls: "TEARDOWN-UNPOSTED",
      why: "customer delete: only non-blocking statuses (DRAFT), compare-and-set on the counted rows",
    },
  ],
  "invoices/payment-row-writer.ts": [
    {
      model: "invoicePayment",
      count: 1,
      cls: "UNAPPLY",
      why: "the one release door (releasePaymentRowInTx), a payment.released row first",
    },
  ],
  "refunds/refund-writer.ts": [
    {
      model: "customerRefund",
      count: 1,
      cls: "TENANT-WIPE",
      why: "tenant data reset helper",
    },
  ],
  "inventory/inventory.service.ts": [
    {
      model: "stockLot",
      count: 1,
      cls: "DERIVED",
      why: "untouched lots are deleted and re-created by the re-post",
    },
  ],
  "system-config/settings.controller.ts": [
    { model: "invoicePayment", count: 1, cls: "TENANT-WIPE", why: "tenant data reset" },
    { model: "invoiceWriteOffEvent", count: 1, cls: "TENANT-WIPE", why: "tenant data reset" },
    { model: "invoice", count: 1, cls: "TENANT-WIPE", why: "tenant data reset" },
    { model: "creditNote", count: 1, cls: "TENANT-WIPE", why: "tenant data reset" },
    { model: "billPayment", count: 1, cls: "TENANT-WIPE", why: "tenant data reset" },
    { model: "vendorBill", count: 1, cls: "TENANT-WIPE", why: "tenant data reset" },
    { model: "counterDayClose", count: 1, cls: "TENANT-WIPE", why: "tenant data reset" },
  ],
  "vendor-bills/supplier-payment-correction.ts": [
    {
      model: "billPayment",
      count: 2,
      cls: "UNAPPLY",
      why: "W-3629: a payment typed wrong and removed (its History row keeps it), and a credit draw taken back whole",
    },
  ],
  "vendor-bills/vendor-bills.service.ts": [
    {
      model: "billPayment",
      count: 4,
      cls: "UNAPPLY",
      why: "credit-draw refund, move-to-credit, and the delete / bulkDelete payment rows of a never-posted bill",
    },
    {
      model: "stockLot",
      count: 1,
      cls: "DERIVED",
      why: "a lot nothing consumed is dropped when a bill's receipt is reversed",
    },
    {
      model: "vendorBill",
      count: 2,
      cls: "TEARDOWN-UNPOSTED",
      why: "delete and bulkDelete: a posted bill is 409 BILL_POSTED_USE_VOID (W-1504 R15)",
    },
  ],
};

const stripComments = (src: string) =>
  src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((l) => (/^\s*\/\//.test(l) ? "" : l))
    .join("\n");

/** Counts `.model.delete(` and `.model.deleteMany(` per model, whatever the receiver and line breaks. */
export function scan(src: string): Partial<Record<(typeof MODELS)[number], number>> {
  const code = stripComments(src);
  const out: Partial<Record<(typeof MODELS)[number], number>> = {};
  for (const m of MODELS) {
    const n = (code.match(new RegExp(`\\.${m}\\s*\\.\\s*(delete|deleteMany)\\s*\\(`, "g")) ?? [])
      .length;
    if (n) out[m] = n;
  }
  return out;
}

function files(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory())
      return ["testing", "node_modules", "dist"].includes(e.name) ? [] : files(p);
    return /\.(ts|js|mjs|cjs)$/.test(e.name) && !/\.(spec|test)\.[tj]s$/.test(e.name) ? [p] : [];
  });
}

describe("posted-record delete inventory (W-1504 R14)", () => {
  /** The inventory of a set of files (relative path -> source): the one function the real test and the probe both use. */
  const inventoryOf = (sources: Record<string, string>) => {
    const out: Record<string, Record<string, number>> = {};
    for (const [rel, src] of Object.entries(sources)) {
      const hits = scan(src);
      if (Object.keys(hits).length) out[rel] = hits;
    }
    return out;
  };
  const sources: Record<string, string> = {};
  for (const f of files(SRC))
    sources[path.relative(SRC, f).split(path.sep).join("/")] = fs.readFileSync(f, "utf8");
  const found = inventoryOf(sources);
  const expected = Object.fromEntries(
    Object.entries(INVENTORY).map(([f, es]) => [
      f,
      Object.fromEntries(es.map((e) => [e.model, e.count])),
    ]),
  );

  it("every delete site of a posted record is listed, with its count per file and model", () => {
    expect(found).toEqual(expected);
  });

  it("every entry says what it is and why", () => {
    for (const es of Object.values(INVENTORY))
      for (const e of es) {
        expect(e.why.length).toBeGreaterThan(10);
        expect(e.count).toBeGreaterThan(0);
      }
  });

  it("no site on AdvancePayment, SupplierCredit or StockMovement", () => {
    for (const hits of Object.values(found))
      for (const m of ["advancePayment", "supplierCredit", "stockMovement"])
        expect(hits).not.toHaveProperty(m);
  });

  it("the only CONVERT-PENDING site is the order-delete invoice teardown", () => {
    const pending = Object.entries(INVENTORY).flatMap(([f, es]) =>
      es.filter((e) => e.cls === "CONVERT-PENDING").map(() => f),
    );
    expect(pending).toEqual(["orders/order-invoice-delete.ts"]);
  });

  it.each([
    ["tx", "await tx.creditNote.delete({ where: { id } });", { creditNote: 1 }],
    ["prisma", "await this.prisma.vendorBill.deleteMany({ where: {} });", { vendorBill: 1 }],
    ["line break", "await tx.stockLot\n  .delete({ where: { id } });", { stockLot: 1 }],
    ["comment", "// await tx.creditNote.delete({ where: { id } });", {}],
    ["block comment", "/* tx.invoice.deleteMany() */", {}],
    ["a read", "await tx.creditNote.findMany({});", {}],
  ])("probe: the scanner sees the %s shape (L-377)", (_n, code, want) => {
    expect(scan(code)).toEqual(want);
  });

  it("probe: an unguarded delete dropped into a new file, or into a listed file, makes the inventory differ", () => {
    expect(inventoryOf(sources)).toEqual(expected); // the control: the real sources match
    const rogue = "\nawait tx.creditNote.delete({ where: { id } });\n";
    expect(inventoryOf({ ...sources, "credit-notes/rogue.ts": rogue })).not.toEqual(expected);
    const listed = "invoices/invoices.service.ts";
    expect(inventoryOf({ ...sources, [listed]: sources[listed] + rogue })).not.toEqual(expected);
  });
});
