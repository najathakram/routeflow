import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";
import { parseInvoiceLayout } from "./invoice-layout";

/**
 * W-3739: the business picks where the open balance block prints. The real template, compiled as in
 * invoice-pdf-item-count.spec.ts.
 */
function loadTemplate() {
  const file = path.join(__dirname, "invoice-pdf-template.tsx");
  const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: {
      jsx: ts.JsxEmit.React,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
      target: ts.ScriptTarget.ES2021,
    },
  });
  const load = (id: string) =>
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    id.endsWith("pdf-how-to-pay") // Jest has no .tsx transform: the shared block is stubbed (not under test here)
      ? { PdfHowToPay: () => null }
      : id.endsWith("pdf-product-totals")
        ? { PdfProductTotals: () => null }
        : require(id.startsWith(".") ? path.resolve(__dirname, id) : id);
  const mod = { exports: {} as Record<string, any> };
  new Function("require", "module", "exports", outputText)(load, mod, mod.exports);
  return mod.exports;
}

const { InvoicePdfTemplate } = loadTemplate();

type El = { type?: unknown; key?: string | null; props?: Record<string, any> };

/** Every printed string of the element tree, in reading order. */
function texts(node: any): string[] {
  if (Array.isArray(node)) return node.flatMap(texts);
  if (typeof node === "string" || typeof node === "number") return [String(node)];
  return node?.props ? texts(node.props.children) : [];
}

const printed = (accountPlace?: string) =>
  texts(
    InvoicePdfTemplate({
      invoice: {
        invoiceNumber: "INV-1",
        status: "SENT",
        createdAt: new Date("2026-11-01T12:00:00Z"),
        subtotal: 50,
        total: 50,
        taxAmount: 0,
        discount: 0,
        shippingFee: 0,
        items: [],
        payments: [],
        customer: { businessName: "Acme Buyer", addresses: [] },
        accountRows: [{ kind: "openBalance", label: "Open balance", amount: 1234567.89 }],
        ...(accountPlace ? { accountPlace } : {}),
      },
    }),
  );

describe("where the open balance prints", () => {
  const at = (all: string[], text: string) => all.indexOf(text);

  it.each([undefined, "due", "top", "bottom"])("%s: printed exactly once", (place) => {
    expect(printed(place).filter((t) => t === "Open balance")).toHaveLength(1);
  });

  it("under Balance Due by default, top right in the header, or bottom left beside the totals", () => {
    for (const place of [undefined, "due"]) {
      const all = printed(place);
      expect(at(all, "Open balance")).toBeGreaterThan(at(all, "Balance Due"));
    }
    const top = printed("top");
    expect(at(top, "Open balance")).toBeLessThan(at(top, "Acme Buyer"));
    const bottom = printed("bottom");
    expect(at(bottom, "Open balance")).toBeGreaterThan(at(bottom, "Acme Buyer"));
    expect(at(bottom, "Open balance")).toBeLessThan(at(bottom, "Items"));
  });

  it("the stored setting: only top and bottom move it", () => {
    const place = (v?: string) =>
      parseInvoiceLayout({ "invoice.accountBalancePlace": v }).accountBalancePlace;
    expect([place(), place("Top"), place("top"), place("bottom")]).toEqual([
      "due",
      "due",
      "top",
      "bottom",
    ]);
  });
});
