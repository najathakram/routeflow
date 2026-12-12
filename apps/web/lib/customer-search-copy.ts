/** The words every customer search says when it finds nobody, and how a long typed term is shown (W-1918). */
export const LONG_SEARCH_CHARS = 40;

const isLong = (term: string) => term.trim().length > LONG_SEARCH_CHARS;

/** The typed term as a label: a long one is cut with an ellipsis so it cannot push a button out of its list. */
export function shortenTerm(term: string): string {
  const t = term.trim();
  return isLong(t) ? `${t.slice(0, LONG_SEARCH_CHARS).trimEnd()}…` : t;
}

/** "No customers found" (with or without its full stop, as the screen already words it); a long term adds the way out. */
export function noCustomersText(term: string, base = "No customers found."): string {
  if (!isLong(term)) return base;
  return `${base.endsWith(".") ? base : `${base}.`} Try a shorter search.`;
}

/** `Add "<typed>" as a new customer`: the label (cut when long) and a tooltip with the whole name only when it was cut. */
export function addNewCustomerLabel(term: string): { label: string; title?: string } {
  const full = `Add "${term.trim()}" as a new customer`;
  return isLong(term)
    ? { label: `Add "${shortenTerm(term)}" as a new customer`, title: full }
    : { label: full };
}
