/**
 * IF-6a: the template is mocked under Jest (moduleNameMapper), so its wording is pinned on the source.
 * The api Jest config runs `*.spec.ts` only, hence this name rather than `.spec.tsx`.
 */
import * as fs from "fs";
import * as path from "path";

const src = fs.readFileSync(path.join(__dirname, "packing-slip-pdf-template.tsx"), "utf8");

describe("PackingSlipPdfTemplate", () => {
  it("title and header", () => {
    expect(src).toContain(">Packing slip (to pack)<");
    // The header line names the source document ("For invoice INV-x" / "For order ORD-y").
    expect(src).toMatch(/\{p\.heading\}/);
    expect(src).toContain(">{p.qtyTitle}<"); // W-3737: "To pack" or "Packed of ordered", packing-slip-data.spec.ts
    expect(src).not.toMatch(/shipped/i);
  });
});

describe("PackingSlipPdfTemplate: Total by product (W-2719)", () => {
  it("prints the page's rows under the lines", () => {
    expect(src).toContain("<PdfProductTotals rows={p.productTotals}");
    expect(src.indexOf("<PdfProductTotals")).toBeGreaterThan(src.indexOf("p.lines.map"));
  });
});

describe("PackingSlipPdfTemplate: order notes (W-3737)", () => {
  it("prints the page's notes above the lines, in a block that may wrap", () => {
    expect(src).toMatch(/\{p\.notes \? \(\s*<View style=\{styles\.notes\}>/);
    expect(src.indexOf("{p.notes}")).toBeGreaterThan(-1);
    expect(src.indexOf("{p.notes}")).toBeLessThan(src.indexOf("styles.th}"));
  });
});
