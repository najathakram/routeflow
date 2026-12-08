import * as fs from "fs";
import * as path from "path";

/**
 * R5-1 (SA-814 §3, B296): InvoiceItem.taxRate is Decimal(9,6) (a fraction, a percent to 4 dp), so the invoice edit
 * line input shows the percent (4 decimals = the 6-dp fraction) and the settings default-rate input accepts 4 decimals of percent. Source pins:
 * both pages are thousands of lines and not mountable here; the rule itself is pinned in
 * packages/pricing/src/tax-precision.spec.ts.
 */
const edit = fs.readFileSync(path.join(__dirname, "[id]/edit/page.tsx"), "utf8");
const settings = fs.readFileSync(path.join(__dirname, "../settings/page.tsx"), "utf8");

describe("tax rate precision on the web inputs", () => {
  it("the invoice edit line Tax % input keeps 4 decimals of percent through the pricing converters", () => {
    const tax = edit.slice(edit.indexOf('<MobileField label="Tax %">'));
    const input = tax.slice(0, tax.indexOf("</MobileField>"));
    expect(input).toMatch(/decimals=\{TAX_PERCENT_DECIMALS\}/);
    expect(input).not.toMatch(/decimals=\{4\}/);
    expect(input).not.toMatch(/\bmax=/); // W-1752: a clamp turns a typed 825 into 100%
    expect(input).not.toMatch(/\/ 100/);
    expect(input).toMatch(/taxPercentToFraction/);
    expect(input).toMatch(/taxFractionToPercent/);
    expect(edit).toMatch(/taxPercentToFraction,[\s\S]*?from "@routeflow\/pricing"/);
  });

  it("the settings default tax rate accepts 4 decimals of percent and refuses a 5th", () => {
    const field = settings.slice(settings.indexOf('label="Default tax rate"'));
    const input = field.slice(0, field.indexOf("error={errors.taxRate"));
    expect(input).toMatch(/step="0\.0001"/);
    expect(input).not.toMatch(/step="0\.01"/);
    expect(settings).toMatch(/taxPercentPrecisionError/);
    // review Q5: the cap holds a CHANGED rate only; the stored one is handed to the check
    expect(settings).toMatch(/taxPercentPrecisionError\(v, savedTaxRate\)/);
    expect(settings).toMatch(
      /profileSchemaFor\(canEditTimeZone, savedSettings\?\.taxRate(, canEditTimeZone)?\)/,
    );
  });
});
