// SA-1295 A1 C6 Rule 3: on a file with no transaction-type column, the fallback sourceKey carries
// the SIGN CLASS of the document, never an inferred kind. A later linked load can then refine the
// kind (NEGATIVE_UNKNOWN -> CREDIT_MEMO) without re-keying. A key never changes once written.

export type SignClass = "untyped+" | "untyped-";

/** `net` is the document's net of the file's totals; null (no totals) and zero class as untyped+. */
export function signClassOf(net: number | null): SignClass {
  return net !== null && net < 0 ? "untyped-" : "untyped+";
}

/**
 * IF-3b ruling 1c: the one document-number normaliser (trim, collapse inner whitespace, lower-case). The fallback key,
 * the opening duplicate pass, history's grouping and the cross-source match all use it, so one number is one document.
 * The stored `sourceNumber` keeps the file's own text.
 */
export function normaliseDocNumber(docNumber: string): string {
  return docNumber.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * R-1442: a database prefilter for numbers that normalise to `normaliseDocNumber(docNumber)`. Every such spelling holds
 * this text case-insensitively, so `contains` + insensitive finds them all; the caller then compares normalised numbers
 * exactly. The longest piece without whitespace or a backslash (a LIKE escape) is used; "" means no prefilter applies.
 */
export function docNumberProbe(docNumber: string): string {
  return docNumber
    .toLowerCase()
    .split(/[\s\\]+/)
    .reduce((best, piece) => (piece.length > best.length ? piece : best), "");
}

export function buildFallbackSourceKey(signClass: SignClass, docNumber: string): string {
  return `${signClass}:${normaliseDocNumber(docNumber)}`;
}
