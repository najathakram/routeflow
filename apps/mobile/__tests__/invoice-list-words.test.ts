/**
 * SA-C words check on #4713 (7304492768): the mobile Invoices tab says each fact the way web does.
 * - a failed row print is the house failure line, "Couldn't print the PDF. Try again." (as web's download, #4648);
 * - the overdue figure reads "Overdue by {n} days" ("1 day" singular), web's two-fact wording (7281812566);
 * - each sort chip's accessible name is "Sort by {label}" (LT-4, 7274592953).
 */
import * as fs from "fs";
import * as path from "path";
import { INVOICE_LIST_COPY, INVOICE_SORTS, sortChips } from "../lib/invoice-list-params";
import { overdueLine } from "../lib/invoice-row-figures";

describe("mobile invoice list words (SA-C, #4713)", () => {
  it("a failed print says the house failure line", () => {
    expect(INVOICE_LIST_COPY.printFailed).toBe("Couldn't print the PDF. Try again.");
  });

  it.each([
    [1, "Overdue by 1 day"],
    [2, "Overdue by 2 days"],
    [19, "Overdue by 19 days"],
  ])("%i days past due reads %p", (n, words) => {
    expect(overdueLine(n)).toBe(words);
  });

  it("each sort chip keeps its label and is named Sort by {label}", () => {
    expect(sortChips()).toEqual([
      { label: "Newest", accessibilityLabel: "Sort by Newest" },
      { label: "Oldest", accessibilityLabel: "Sort by Oldest" },
      { label: "Due date", accessibilityLabel: "Sort by Due date" },
      { label: "Total", accessibilityLabel: "Sort by Total" },
    ]);
    expect(sortChips().map((c) => c.label)).toEqual(INVOICE_SORTS.map((s) => s.label));
  });

  // The screen reads the words from these helpers, never its own copy.
  it("the Invoices tab uses the helpers, with no literal of its own", () => {
    const src = fs.readFileSync(
      path.join(__dirname, "../app/(operator)/(tabs)/invoices/index.tsx"),
      "utf8",
    );
    expect(src).toContain("printInvoiceRow(inv, {");
    // The /pdf failure line is the row-print helper's (R-787 moved the print path there).
    const printSrc = fs.readFileSync(path.join(__dirname, "../lib/invoice-row-print.ts"), "utf8");
    expect(printSrc).toContain("INVOICE_LIST_COPY.printFailed");
    expect(printSrc).not.toMatch(/Couldn't print the PDF.["']/);
    expect(src).toContain("overdueLine(daysOverdue)");
    expect(src).toContain("chips={sortChips()}");
    expect(src).not.toMatch(/days overdue|Couldn't print the PDF\.["']/);
  });
});
