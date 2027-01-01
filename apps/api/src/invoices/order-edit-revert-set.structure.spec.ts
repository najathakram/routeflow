import { readdirSync, readFileSync, statSync } from "fs";
import { join } from "path";
import { DEPOSIT_MIRROR_STATUSES } from "./invoice-status-sets";

/**
 * SA-1144 (W-871 reopened), case 13: the refusal of a pre-delivery edit of a paid, part-paid or written-off invoice has ONE
 * selection (`selectEditBlockingInvoices`) and ONE caller (`revertLinkedInvoicesToDraft`, which every pre-delivery edit and
 * merge reaches). A second reader would be a second copy of "which invoices hold money". Source-text pin.
 */
const SRC = join(__dirname, "..");
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory()
      ? walk(p)
      : p.endsWith(".ts") && !p.endsWith(".spec.ts")
        ? [p]
        : [];
  });

describe("selectEditBlockingInvoices (SA-1144)", () => {
  const home = join(__dirname, "order-edit-revert-set.ts");
  const src = readFileSync(home, "utf8");

  it("is exported from order-edit-revert-set.ts, and no other production file reads it", () => {
    expect(src).toMatch(/export async function selectEditBlockingInvoices\(/);
    const others = walk(SRC).filter(
      (f) => f !== home && /selectEditBlockingInvoices/.test(readFileSync(f, "utf8")),
    );
    expect(others).toEqual([]);
  });

  it("is called exactly once, inside revertLinkedInvoicesToDraft", () => {
    const calls = src.match(/await selectEditBlockingInvoices\(/g) ?? [];
    expect(calls).toHaveLength(1);
    const body = src.slice(src.indexOf("export async function revertLinkedInvoicesToDraft("));
    expect(body).toMatch(/await selectEditBlockingInvoices\(/);
  });

  it("the money-holding statuses are one list (PAID, PARTIAL, WRITTEN_OFF), read by the fragment; the helper reads the fragment", () => {
    const fn = src.slice(src.indexOf("export async function selectEditBlockingInvoices("));
    expect(fn).toMatch(/\.\.\.EDIT_BLOCKING_INVOICE_WHERE/);
    expect(src).toMatch(
      /EDIT_BLOCKING_STATUSES: InvoiceStatus\[\] = \[\s*InvoiceStatus\.PAID,\s*InvoiceStatus\.PARTIAL,\s*InvoiceStatus\.WRITTEN_OFF,\s*\]/,
    );
  });

  it("EDIT_BLOCKING_INVOICE_WHERE has two readers: the edit refusal (this file) and merge-candidates.ts (SA-1144 D7)", () => {
    const readers = walk(SRC).filter(
      (f) => f !== home && /EDIT_BLOCKING_INVOICE_WHERE/.test(readFileSync(f, "utf8")),
    );
    expect(readers.map((f) => f.split(/[\\/]/).pop())).toEqual(["merge-candidates.ts"]);
    expect(src.match(/\.\.\.EDIT_BLOCKING_INVOICE_WHERE/g)).toHaveLength(1);
    expect(
      readFileSync(join(SRC, "orders", "merge-candidates.ts"), "utf8").match(
        /invoices: \{ none: EDIT_BLOCKING_INVOICE_WHERE \}/g,
      ),
    ).toHaveLength(1);
  });

  it("one list says when a deposit invoice follows its order, without PAID; four files read it (W-3671)", () => {
    expect(DEPOSIT_MIRROR_STATUSES).toEqual(["SENT", "VIEWED", "PARTIAL", "OVERDUE"]);
    const named = walk(SRC).filter((f) => /DEPOSIT_MIRROR_STATUSES/.test(readFileSync(f, "utf8")));
    expect(named.map((f) => f.split(/[\\/]/).pop()).sort()).toEqual([
      "invoice-status-sets.ts",
      "invoices.service.ts",
      "order-draft-plan.ts",
      "order-edit-revert-set.ts",
      "run-invoice-balance.ts",
    ]);
    for (const f of named)
      expect(readFileSync(f, "utf8")).not.toMatch(
        /SENT,\s*InvoiceStatus\.VIEWED,\s*InvoiceStatus\.PARTIAL,\s*InvoiceStatus\.OVERDUE,\s*(InvoiceStatus\.PAID,\s*)?\]\)?;/,
      );
  });
});
