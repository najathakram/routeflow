/**
 * Test-only harness for the invoice PDF template (W-1486 PR-2). Jest maps `./invoice-pdf-template` to a stub and has no
 * .tsx transform, so this compiles the real file with the TypeScript compiler and walks the element tree it returns.
 * The loader is the one `invoice-pdf-rows.spec.ts` and `invoice-pdf-item-count.spec.ts` each copy; this one also expands
 * the template's own function components (`StatusBadge` today), so text drawn inside one is seen. The react-pdf
 * primitives (Document, Page, View, Text, Image, Link) are leaves: under Jest they are stubs that render nothing.
 *
 * Lives under `testing/`, which `tsconfig.build.json` leaves out of dist (it loads `typescript`, a dev dependency).
 * Real pagination needs the real renderer, which is ESM and can't run under Jest.
 */
import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";

const INVOICES_DIR = path.join(__dirname, "..");

/** One element of the tree: a react-pdf primitive, a fragment, or a template component. */
export type PdfEl = { type?: unknown; key?: string | null; props?: Record<string, unknown> };

type TemplateModule = { InvoicePdfTemplate: (p: { invoice: Record<string, unknown> }) => unknown };

let cached: TemplateModule | null = null;

/** Any real PDF `.tsx` file compiled to CommonJS, with its `.tsx` neighbours (W-3658: not the invoice template only). */
export function compilePdfTsx(file: string): Record<string, unknown> {
  const compile = compilePdfTsx;
  const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: {
      jsx: ts.JsxEmit.React,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
      target: ts.ScriptTarget.ES2021,
    },
  });
  const dir = path.dirname(file);
  const load = (id: string) => {
    const target = id.startsWith(".") ? path.resolve(dir, id) : id;
    // W-1486: Jest does not resolve a .tsx neighbour (the shared PdfHowToPay block), so it is compiled the same way.
    if (id.startsWith(".") && fs.existsSync(`${target}.tsx`)) return compile(`${target}.tsx`);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require(target);
  };
  const mod = { exports: {} as Record<string, unknown> };
  // Test-only: runs the template file just compiled above (as the two specs' copies do); never in dist.
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  new Function("require", "module", "exports", outputText)(load, mod, mod.exports);
  return mod.exports;
}

/** The real `invoice-pdf-template.tsx`, compiled to CommonJS once per test file. */
export function loadInvoicePdfTemplate(): TemplateModule {
  if (cached) return cached;
  const mod = { exports: compilePdfTsx(path.join(INVOICES_DIR, "invoice-pdf-template.tsx")) };
  cached = mod.exports as unknown as TemplateModule;
  return cached;
}

/** The react-pdf primitives, by identity: the walker never calls these. */
function primitives(): Set<unknown> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const pdf = require("@react-pdf/renderer") as Record<string, unknown>;
  return new Set(
    ["Document", "Page", "View", "Text", "Image", "Link"].map((k) => pdf[k]).filter(Boolean),
  );
}

/**
 * Every element under `node`, in document order. An element whose type is a function that is not a react-pdf
 * primitive is a template component: it is called with its props and its output is walked too.
 */
export function walkPdfTree(node: unknown, seen: PdfEl[] = [], leaves = primitives()): PdfEl[] {
  if (Array.isArray(node)) {
    for (const n of node) walkPdfTree(n, seen, leaves);
    return seen;
  }
  if (node && typeof node === "object" && "props" in node) {
    const el = node as PdfEl;
    seen.push(el);
    if (typeof el.type === "function" && !leaves.has(el.type)) {
      walkPdfTree((el.type as (p: unknown) => unknown)(el.props ?? {}), seen, leaves);
    } else {
      walkPdfTree(el.props?.children, seen, leaves);
    }
  }
  return seen;
}

/** The template's tree for one invoice. */
export function renderInvoicePdfTree(invoice: Record<string, unknown>): PdfEl[] {
  return walkPdfTree(loadInvoicePdfTemplate().InvoicePdfTemplate({ invoice }));
}

/**
 * Each element's own text: its direct string and number children joined, so `Invoice Date: {date}` reads as one
 * string. Empty strings are dropped.
 */
export function pdfTexts(tree: readonly PdfEl[]): string[] {
  return tree
    .map((el) =>
      [el.props?.children]
        .flat()
        .filter((c): c is string | number => typeof c === "string" || typeof c === "number")
        .join(""),
    )
    .filter((t) => t.trim() !== "");
}
