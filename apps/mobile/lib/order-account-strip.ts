/**
 * View model for the New order account strip (web twin: CustomerAccountStrip). Pure: no api-client or react imports.
 * It informs and never blocks; it computes NO amount (the owed figure and the counts are the server's); a failed read
 * says so and is never $0; no customer renders nothing.
 */
export const ACCOUNT_STRIP_FAILED_COPY = "Couldn't load account info";
export const ACCOUNT_STRIP_LOADING_COPY = "Checking account…";

export type Read<T> = { state: "loading" } | { state: "failed" } | { state: "ready"; data: T };

export interface StripInvoice {
  id: string;
  invoiceNumber: string;
  issueDate?: string | null;
  dueDate?: string | null;
  balanceDue?: number | null;
  createdAt?: string | null;
}

export interface AccountStripInput {
  customerId: string | null | undefined;
  owed: Read<number>;
  open: Read<{ rows: StripInvoice[]; total: number }>;
  overdue: Read<{ total: number; oldestDueDate: string | null }>;
  /** The business's calendar day (YYYY-MM-DD); null when its zone is unknown (day counts are dropped). */
  today: string | null;
}

export interface StripRow {
  id: string;
  label: string;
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
      rows: StripRow[];
      /** Open invoices beyond the rows listed (server total less rows listed). */
      moreCount: number;
    };

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const money = (n: number) =>
  `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** The calendar day in an IANA zone, as YYYY-MM-DD (UTC when the zone is unknown). */
export function todayInZone(zone: string, now: Date): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

/** Whole calendar days past a stored UTC-midnight due date; 0 when not late or unknown. */
function daysPastDue(today: string | null, dueDate: string | null | undefined): number {
  if (!today || !dueDate || !/^\d{4}-\d{2}-\d{2}$/.test(today)) return 0;
  const due = dueDate.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(due)) return 0;
  const diff = Math.round(
    (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${due}T00:00:00Z`)) / 86_400_000,
  );
  return diff > 0 ? diff : 0;
}

export function accountStripView(input: AccountStripInput): AccountStripView {
  if (!input.customerId) return { kind: "hidden" };
  const { owed, open, overdue, today } = input;
  if (owed.state === "failed" || open.state === "failed" || overdue.state === "failed") {
    return { kind: "failed", line: ACCOUNT_STRIP_FAILED_COPY };
  }
  if (owed.state !== "ready" || open.state !== "ready" || overdue.state !== "ready") {
    return { kind: "loading", line: ACCOUNT_STRIP_LOADING_COPY };
  }
  const page = open.data.rows;
  const rows = page
    .filter((r) => (r.balanceDue ?? 0) > 0.001)
    .sort((a, b) => {
      const ad = a.issueDate ?? "";
      const bd = b.issueDate ?? "";
      return ad !== bd
        ? ad.localeCompare(bd)
        : (a.createdAt ?? "").localeCompare(b.createdAt ?? "");
    })
    .map((r) => {
      const late = daysPastDue(today, r.dueDate);
      const tail = late > 0 ? ` · ${plural(late, "day", "days")} overdue` : "";
      return { id: r.id, label: `${r.invoiceNumber} · ${money(r.balanceDue ?? 0)} due${tail}` };
    });
  const openCount = Math.max(open.data.total, page.length);
  if (openCount === 0 && owed.data <= 0) {
    return {
      kind: "ready",
      tone: "neutral",
      line: "No open invoices",
      expandable: false,
      rows: [],
      moreCount: 0,
    };
  }
  const overdueCount = overdue.data.total;
  const late = daysPastDue(today, overdue.data.oldestDueDate);
  const parts = [`Owes ${money(owed.data)}`];
  if (openCount > 0) parts.push(`${openCount} open`);
  if (overdueCount > 0) {
    parts.push(
      late > 0 ? `oldest ${plural(late, "day", "days")} overdue` : `${overdueCount} overdue`,
    );
  }
  return {
    kind: "ready",
    tone: overdueCount > 0 ? "warn" : "neutral",
    line: parts.join(" · "),
    expandable: rows.length > 0,
    rows,
    moreCount: Math.max(openCount - rows.length, 0),
  };
}
