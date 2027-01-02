/**
 * W-1474 R2 (L-406): every staff payment writer that can carry a check calls the ONE check rule
 * (payment-check-fields.ts). A writer listed here that drops the call, or a new `reference: dto.reference` write in
 * these files, fails this census.
 */
import { readFileSync } from "fs";
import { join } from "path";

const src = (rel: string) => readFileSync(join(__dirname, "..", rel), "utf8");

/** The body of `name` (from its declaration to the next top-level member), so the call is pinned per writer. */
function bodyOf(text: string, decl: RegExp): string {
  const m = decl.exec(text);
  if (!m) throw new Error(`writer not found: ${decl}`);
  const rest = text.slice(m.index);
  // a top-level `export function` ends at its closing brace (its statements sit at 2-space indent too)
  if (/^\n?export /.test(m[0])) {
    const close = rest.search(/\n}\n/);
    return close < 0 ? rest : rest.slice(0, close + 2);
  }
  const next = rest
    .slice(1)
    .search(/\n {2}(?:async |private |public |static )*[a-zA-Z]+\(|\nexport /);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

const WRITERS: Array<{ label: string; file: string; decl: RegExp; call: RegExp }> = [
  {
    label: "invoice record",
    file: "invoices/invoice-payments.ts",
    decl: /export async function writeInvoicePayment\(/,
    call: /resolveCheckFields\(dto\)/,
  },
  {
    label: "payment edit",
    file: "invoices/invoice-payments.ts",
    decl: /export async function updatePayment\(/,
    call: /resolveCheckEdit\(full, payment\)[\s\S]*\.\.\.checkEdit,/,
  },
  {
    label: "standalone record",
    file: "invoices/standalone-payment-writer.ts",
    decl: /async writeStandalonePayment\(/,
    call: /\.\.\.resolveCheckFields\(dto\)/,
  },
  {
    label: "advance record",
    file: "customers/advance-payment-data.ts",
    decl: /export async function advancePaymentData\(/,
    call: /resolveCheckFields\(dto\)\.reference/,
  },
  {
    label: "edit dedupe identity",
    file: "invoices/payment-edit-ref.ts",
    decl: /export function editDedupeKey\(/,
    call: /resolveCheckFields\(dto\)\.reference/,
  },
  {
    label: "keyed dedupe and lock",
    file: "invoices/payment-idempotency.ts",
    decl: /export function keyedPayment</,
    call: /resolveCheckFields\(keyed\.req\)\.reference/,
  },
];

describe("W-1474 R2: payment-check-writers census", () => {
  it.each(WRITERS)("$label calls the check rule", ({ file, decl, call }) => {
    expect(bodyOf(src(file), decl)).toMatch(call);
  });

  it("every staff writer calls resolveCheckFields", () => {
    const files = [...new Set(WRITERS.map((w) => w.file))];
    for (const f of files) {
      expect(src(f)).toMatch(/from "(?:\.\/|\.\.\/invoices\/)payment-check-fields"/);
    }
  });

  it("no staff writer file writes the raw body reference any more", () => {
    for (const f of [
      "invoices/standalone-payment-writer.ts",
      "customers/advance-payment-data.ts",
    ]) {
      expect(src(f)).not.toMatch(/reference: dto\.reference/);
    }
  });
});
