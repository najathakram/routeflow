// ─── Bill terms (client-side Due Date math — bills have no server-side
// terms→dueDate machinery) — same values as invoices/new/page.tsx TERMS_OPTIONS
// and suppliers/page.tsx's defaultTerms select ────────────────────────────────

export const BILL_TERMS_OPTIONS = [
  { value: "", label: "Select terms…" },
  { value: "Due on Receipt", label: "Due on Receipt" },
  { value: "Net 15", label: "Net 15" },
  { value: "Net 30", label: "Net 30" },
  { value: "Net 45", label: "Net 45" },
  { value: "Net 60", label: "Net 60" },
];

export function getDaysForBillTerms(terms: string): number | null {
  switch (terms) {
    case "Due on Receipt":
      return 0;
    case "Net 15":
      return 15;
    case "Net 30":
      return 30;
    case "Net 45":
      return 45;
    case "Net 60":
      return 60;
    default:
      return null;
  }
}
