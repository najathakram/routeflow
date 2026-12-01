import { INVOICE_TEMPLATE_SECTIONS, templateLabel } from "@routeflow/types";
import { BRAND } from "@routeflow/types/brand";

// SA-C 7314526600 on #4741: pending rows carry their final labels now (PR-4 to PR-6 flip only the kind), and the locked
// footer row takes the product name from the one brand constant.
const label = (id: string) => INVOICE_TEMPLATE_SECTIONS.find((s) => s.id === id)?.label;

describe("invoice template labels (SA-C)", () => {
  it.each([
    ["hideDueTerms", "Show due date and terms"],
    ["showPaymentInstructions", "Show how to pay"],
    ["availableCredit", "Show credit on account"],
    ["footerText", "Footer text"],
  ])("%s reads %p", (id, words) => {
    expect(label(id)).toBe(words);
  });

  it("the footer row names the product only through the brand constant", () => {
    const raw = label("poweredBy") as string;
    expect(raw).not.toContain(BRAND.name);
    expect(templateLabel(raw, BRAND.name)).toBe(`Powered by ${BRAND.name} and the generated date`);
  });
});
