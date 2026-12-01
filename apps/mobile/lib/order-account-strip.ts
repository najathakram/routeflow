/** New order account strip view model (web twin: CustomerAccountStrip). Pure; computes no amount (server figures). */
export const ACCOUNT_STRIP_FAILED_COPY = "Couldn't load account info";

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
  /** Business calendar day (YYYY-MM-DD); null = zone unknown, day counts dropped. */
  today: string | null;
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
      moreCount: number;
    };

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const money = (n: number) =>
  `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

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
    return { kind: "loading", line: "Checking account…" };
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
    const line = "No open invoices";
    return { kind: "ready", tone: "neutral", line, expandable: false, rows: [], moreCount: 0 };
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
