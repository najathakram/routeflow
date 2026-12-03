import * as fs from "fs";
import * as path from "path";

/**
 * SA-1211 BF-7 sites pin: no api document renderer formats money itself. A PDF file (its name says "pdf", or it imports
 * @react-pdf/renderer) never builds `$${...toFixed(2)}`; money text comes from fmtPdfMoney (common/pdf-money.ts), so
 * grouping and rounding stay in one place. Style: no-bare-cron.spec.ts.
 */
const SRC = path.resolve(__dirname, "..");
// Two hand-rolled forms: a template literal `$${x.toFixed(2)}`, and a string ending in the dollar sign joined to the
// number ("$" + x.toFixed(2), '$' + ..., ["$", x.toFixed(2)].join), within one statement. R-33 L2: the statement may
// wrap (Prettier splits a long concatenation), so newlines are allowed; the 160-char bound keeps a JSX block, which has
// no semicolons, from joining an unrelated "$" to a later quantity. Third form: JSX text, a literal "$" right after a tag
// (`<Text>${x.toFixed(2)}</Text>`); a plain template interpolation (`Qty ${n.toFixed(2)}`) has no ">" before it.
const HAND_ROLLED_MONEY =
  /\$\$\{[^`]*?\.toFixed\(\s*2\s*\)|\$["'`]\s*[+,][^;]{0,160}?\.toFixed\(\s*2\s*\)|>\s*\$\{[^}]*?\.toFixed\(\s*2\s*\)/;

function pdfFiles(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "node_modules") pdfFiles(full, out);
    } else if (
      /\.tsx?$/.test(e.name) &&
      !/\.(spec|test)\.tsx?$/.test(e.name) &&
      // R-32 L2: a file is a PDF file when its name says so OR it imports the renderer
      (/pdf/i.test(e.name) || fs.readFileSync(full, "utf8").includes("@react-pdf/renderer"))
    ) {
      out.push(full);
    }
  }
  return out;
}

describe("api document renderers format money through fmtPdfMoney only (BF-7)", () => {
  it("self-test: the pin goes red on a planted hand-rolled site, and not on the helper's use", () => {
    expect(
      HAND_ROLLED_MONEY.test("const fmt = (n: number) => `$${roundMoney(n).toFixed(2)}`;"),
    ).toBe(true);
    expect(HAND_ROLLED_MONEY.test("n < 0 ? `−$${roundMoney(Math.abs(n)).toFixed(2)}` : x")).toBe(
      true,
    );
    expect(HAND_ROLLED_MONEY.test("const fmt = (n: number) => fmtPdfMoney(n);")).toBe(false);
  });

  it("self-test (L1): the pin also goes red on a concatenated amount, whatever the quotes or spacing", () => {
    for (const planted of [
      `const fmt = (n: number) => "$" + n.toFixed(2);`,
      `const fmt = (n: number) => '$' + roundMoney(n).toFixed(2);`,
      "const fmt = (n: number) => '$'+Math.abs(n).toFixed( 2 );",
      `const t = "Total: $" + (a + b).toFixed(2);`,
      `const t = ["$", n.toFixed(2)].join("");`,
      // R-33 L2: Prettier splits a long concatenation over two lines
      `const fmt = (n: number) =>
  "$" +
  Number(n).toFixed(2);`,
      // JSX text: a literal "$" after the tag, then the expression (not `$${`)
      "<Text style={s.total}>${total.toFixed(2)}</Text>",
      "<Text>\n  ${roundMoney(line.amount).toFixed(2)}\n</Text>",
    ]) {
      expect([planted, HAND_ROLLED_MONEY.test(planted)]).toEqual([planted, true]);
    }
    // not money: a bare quantity, and the helper itself
    expect(HAND_ROLLED_MONEY.test(`const q = "Qty " + n.toFixed(2);`)).toBe(false);
    expect(HAND_ROLLED_MONEY.test("const q = `Qty ${n.toFixed(2)}`;")).toBe(false);
    expect(HAND_ROLLED_MONEY.test("<Text>{qty.toFixed(2)}</Text>")).toBe(false);
    expect(HAND_ROLLED_MONEY.test(`const fmt = (n: number) => fmtPdfMoney(n);`)).toBe(false);
  });

  it("scanned the real PDF files (guards a path typo turning the scan vacuous)", () => {
    const files = pdfFiles(SRC).map((f) => path.relative(SRC, f).split(path.sep).join("/"));
    expect(files).toEqual(
      expect.arrayContaining([
        "invoices/invoice-pdf-template.tsx",
        "invoices/invoice-pdf-item.ts",
        "customers/account-statement-pdf-model.ts",
        "buyer/statement-pdf-template.tsx",
        // R-32 L2: a renderer whose name does not say "pdf" is scanned too (it imports @react-pdf/renderer)
        "orders/packing-slip.service.ts",
        "tobacco/tobacco-report.service.ts",
      ]),
    );
  });

  it("no PDF file builds a dollar amount with toFixed(2)", () => {
    const bad = pdfFiles(SRC)
      .filter((f) => HAND_ROLLED_MONEY.test(fs.readFileSync(f, "utf8")))
      .map((f) => path.relative(SRC, f).split(path.sep).join("/"));
    expect(bad).toEqual([]);
  });
});
