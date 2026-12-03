/** New order account strip view model (web twin: CustomerAccountStrip). Pure; computes no amount (server figures). */
export const ACCOUNT_STRIP_FAILED_COPY = "Couldn't load account info";

export type Read<T> = { state: "loading" } | { state: "failed" } | { state: "ready"; data: T };

/** One open row of the account statement (`AccountStatementInvoice`): the server's own figures and days late. */
export interface StripInvoice {
  id: string;
  invoiceNumber: string;
  unpaid: number;
  /** The server's days past due (0 when not due yet, and always 0 on an unsent draft). */
  daysLate: number;
  /** A delivered order's invoice that is still a DRAFT: owed, but never sent, so never overdue. */
  notSentYet?: boolean;
}

export interface AccountStripInput {
  customerId: string | null | undefined;
  /** B1587: ONE read, the account statement. The figure, the rows, the open count and the overdue part all come from it. */
  account: Read<{ openBalance: number; rows: StripInvoice[] }>;
}

export type AccountStripView =
  | { kind: "hidden" }
  | { kind: "loading"; line: string }
  | { kind: "failed"; line: string }
  | {
      kind: "ready";
      tone: "warn" | "neutral";
      line: string;
      expandable: boolean;
      rows: { id: string; label: string }[];
    };

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const money = (n: number) =>
  `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function accountStripView(input: AccountStripInput): AccountStripView {
  if (!input.customerId) return { kind: "hidden" };
  const { account } = input;
  if (account.state === "failed") return { kind: "failed", line: ACCOUNT_STRIP_FAILED_COPY };
  if (account.state !== "ready") return { kind: "loading", line: "Checking account…" };
  // The statement's open invoices come uncapped and oldest first; the row order is the server's.
  const { openBalance, rows: open } = account.data;
  const rows = open.map((r) => {
    const tail = r.notSentYet
      ? " · Not sent yet"
      : r.daysLate > 0
        ? ` · ${plural(r.daysLate, "day", "days")} overdue`
        : "";
    return { id: r.id, label: `${r.invoiceNumber} · ${money(r.unpaid)} due${tail}` };
  });
  const openCount = open.length;
  if (openCount === 0 && openBalance <= 0) {
    const line = "No open invoices";
    return { kind: "ready", tone: "neutral", line, expandable: false, rows: [] };
  }
  const overdueRows = open.filter((r) => r.daysLate > 0);
  const oldestLate = overdueRows.reduce((m, r) => Math.max(m, r.daysLate), 0);
  const parts = [`Owes ${money(openBalance)}`];
  if (openCount > 0) parts.push(`${openCount} open`);
  if (overdueRows.length > 0) {
    parts.push(
      oldestLate > 0
        ? `oldest ${plural(oldestLate, "day", "days")} overdue`
        : `${overdueRows.length} overdue`,
    );
  }
  return {
    kind: "ready",
    tone: overdueRows.length > 0 ? "warn" : "neutral",
    line: parts.join(" · "),
    expandable: rows.length > 0,
    rows,
  };
}
