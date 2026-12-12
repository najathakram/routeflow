import { execSync } from "child_process";
import { readFileSync } from "fs";
import { join } from "path";

/**
 * SA-1078 U21: every staff surface that prints a customer's open balance prints it inside `OpenBalanceButton`, so a tap
 * always opens the one statement sheet and no figure is left plain by accident. A new surface that prints the figure adds
 * itself to SURFACES (or to PLAIN_ON_PURPOSE with the reason); the file-set guard below fails until it does.
 */
const ROOT = join(__dirname, "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

/** Each entry: the file, and a regex whose every match is one printed open-balance figure. */
const SURFACES: { file: string; label: string; figure: RegExp; tag?: string }[] = [
  {
    file: "app/(dashboard)/customers/[id]/page.tsx",
    label: "customer page top tile and Billing tab",
    figure: /statementMoney\(statement, statementFailed, \(x\) => x\.outstandingAmount, fmt\)/g,
  },
  {
    // W-1468: the Invoices tab moved into its own component
    file: "app/(dashboard)/customers/[id]/_components/CustomerInvoiceHistory.tsx",
    label: "Invoices tab Open balance card",
    figure: /\{outstandingText\}/g,
  },
  {
    // W-1467: the Profile tab Money card's Open balance figure
    file: "app/(dashboard)/customers/[id]/_components/CustomerMoneyOverview.tsx",
    label: "customer page Money card Open balance",
    figure: /\{money\(\(x\) => x\.outstandingAmount\)\}/g,
  },
  {
    file: "app/(dashboard)/customers/[id]/customer-statement-card.tsx",
    label: "Account history tile and foot",
    figure: /\{balanceDue\}/g,
  },
  {
    file: "app/(dashboard)/orders/_components/CounterCustomerCredit.tsx",
    label: "counter",
    figure: /\{fmt\(v\)\}/g,
  },
  {
    file: "components/CustomerAccountStrip.tsx",
    label: "New order strip",
    figure: /\{parts\[0\]\}/g,
  },
  {
    file: "app/(dashboard)/customers/page.tsx",
    label: "customers list Open balance column",
    figure: /\{fmt\(balance\)\}/g,
  },
  {
    file: "app/(dashboard)/statements/page.tsx",
    label: "Customer statements Open balance column (IF-5b)",
    figure: /\{fmt\(balance\)\}/g,
  },
  {
    file: "app/(dashboard)/finance/reports/page.tsx",
    label: "AR aging total",
    figure: /\{fmt\(rowTotal\)\}/g,
  },
  {
    file: "app/(dashboard)/finance/reports/page.tsx",
    label: "Customer Balance Summary balance",
    figure: /\{fmt\(r\.balance\)\}<\/OpenBalanceButton>/g,
  },
  {
    file: "app/buyer/portal/[seller]/payments/page.tsx",
    label: "buyer portal Payments page Outstanding card (PR-6)",
    figure: /\{fmt\(statement\?\.outstandingAmount \?\? 0\)\}/g,
    tag: "BuyerOpenBalanceButton",
  },
  {
    // SA-1197 A3: the invoice page's account block; only the Open balance figure taps (the parts stay plain)
    file: "app/(dashboard)/invoices/[id]/InvoiceTotalsSummary.tsx",
    label: "invoice page account block Open balance",
    figure: /\{node\}/g, // SA-1228 D5: the shared renderer hands the figure node to this wrapper
  },
];

/** Files that read the figure but do not print it for staff, or print it plainly by a cited SA ruling, with the reason. */
const PLAIN_ON_PURPOSE: Record<string, string> = {
  "components/account-statement/AccountStatementSheet.tsx": "the statement view itself",
  "app/(dashboard)/settings/_components/InvoiceLayoutPreview.tsx":
    "settings preview: a fixed sample, no customer", // SA-1197 A3-2
  "components/InvoiceAccountRows.tsx":
    "the shared account-row renderer; the staff page wraps the tap through its figure prop (SA-1228 D5)",
  "app/(dashboard)/credit-notes/_components/CreditAmountPane.tsx":
    "prints the open balance plainly in the memo's confirm sentence; a statement tap would take the clerk out of an unfinished confirm (SA plan-w1504 R-1525, A3/A4; lead GO 12-04)",
  "app/(dashboard)/credit-notes/_components/CreditMemoForm.tsx":
    "reads the customer's open balance only to hand it to the amount pane's confirm step (B1660 PR-3b); prints none",
  "app/buyer/portal/[seller]/invoices/[id]/page.tsx":
    "buyer portal: prints the server's rows, the buyer gets no staff statement tap (SA-1228 D5)",
};

/** True when `index` sits between an opening `<OpenBalanceButton` and its closing tag. */
function insideButton(src: string, index: number, tag = "OpenBalanceButton"): boolean {
  const before = src.slice(0, index);
  return before.lastIndexOf(`<${tag}`) > before.lastIndexOf(`</${tag}>`);
}

describe("U21: the open-balance figure is only printed inside OpenBalanceButton", () => {
  it.each(SURFACES)("$label ($file)", ({ file, figure, tag }) => {
    const src = read(file);
    const hits = [...src.matchAll(figure)];
    expect(hits.length).toBeGreaterThan(0);
    for (const h of hits) expect(insideButton(src, h.index!, tag)).toBe(true);
  });

  it("no other staff file reads the statement's open balance without being listed", () => {
    const files = execSync(
      // SA-1197 A3-2: InvoiceAccountRow too (a screen printing the server's account rows); --untracked so a new file counts
      'git grep -l --untracked -E "outstandingAmount|openBalance|InvoiceAccountRow" -- "*.tsx" ":!*.test.tsx"',
      // Under the pre-push hook git exports GIT_DIR, which makes cwd the work tree and the grep find nothing.
      { cwd: ROOT, encoding: "utf8", env: gitFreeEnv() },
    )
      .split("\n")
      .filter(Boolean);
    const known = new Set([...SURFACES.map((s) => s.file), ...Object.keys(PLAIN_ON_PURPOSE)]);
    expect(files.filter((f) => !known.has(f))).toEqual([]);
  });
});

describe("SA-1197 A3: the invoice page hands the block its customer", () => {
  // delta-2 L-a: without it the Open balance figure stays plain and every render test is still green
  it("page.tsx passes invoice.customerId to InvoiceTotalsSummary", () => {
    expect(read("app/(dashboard)/invoices/[id]/page.tsx")).toMatch(
      /<InvoiceTotalsSummary\b[^>]*?\bcustomerId=\{invoice\.customerId\}/,
    );
  });
});

function gitFreeEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")),
  ) as NodeJS.ProcessEnv;
}

describe("U22: one name for the figure on the customer page", () => {
  const page = read("app/(dashboard)/customers/[id]/page.tsx");
  const card = read("app/(dashboard)/customers/[id]/customer-statement-card.tsx");
  it("says Open balance, never Outstanding or Balance Due as the figure's label", () => {
    expect(page).not.toMatch(/label="Open Balance"/);
    expect(page).not.toMatch(/>\s*Open Balance\s*</);
    expect(card).not.toMatch(/label: "Balance Due"/);
    expect(card).not.toMatch(/>\s*Balance Due\s*</);
  });
});

describe("A-4: a host of OpenBalanceButton never hides its rows on a background refresh", () => {
  // Closing the sheet refreshes ["reports"]; a `isLoading || isFetching ?` gate unmounts the tapped figure and drops focus.
  // AR aging and Customer Balance Summary moved to `isLoading ?`. The 12 left on the reports page host no button; a report
  // moving to `isLoading` lowers the 12. The pin only shrinks. W-1503 H-2b: Refund History moved out to
  // components/RefundHistoryReport.tsx with its gate (14 -> 13); it hosts no OpenBalanceButton. 662 S1: Bad Debts moved to
  // finance/reports/_components/BadDebtsReport.tsx with its gate (13 -> 12).
  const GATE = /isLoading \|\| isFetching \?/g;
  it("the reports page keeps exactly 12 isLoading || isFetching gates", () => {
    expect(read("app/(dashboard)/finance/reports/page.tsx").match(GATE)?.length ?? 0).toBe(12);
  });
  it.each([
    "app/(dashboard)/customers/[id]/page.tsx",
    "app/(dashboard)/customers/[id]/customer-statement-card.tsx",
    "app/(dashboard)/orders/_components/CounterCustomerCredit.tsx",
    "components/CustomerAccountStrip.tsx",
  ])("%s has none", (file) => {
    expect(read(file).match(GATE)?.length ?? 0).toBe(0);
  });
});
