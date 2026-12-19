/**
 * W-2375: the small scanner behind collections-delete-sites.pin.spec.ts. It finds every Invoice or Customer delete in a source
 * text (Prisma `invoice.delete(` / `customer.deleteMany(` calls, and raw SQL `DELETE FROM "Invoice"` / `"Customer"` inside a
 * `$executeRaw`, `$queryRaw` or `.query(` statement) and says, per delete, whether the SAME function (or the file's top level)
 * already handled the collections rows on an earlier line. Not a parser: comments and string contents are blanked to find
 * braces, and a function body is a `{` whose header looks like a function, a method or an arrow.
 */

export type DeleteKind = "invoice" | "customer";
export interface DeleteSite {
  kind: DeleteKind;
  line: number;
  handled: boolean;
}

const CONTROL = /^\s*(?:\}\s*)?(?:if|for|while|switch|catch|with|else|try|do|finally)\b/;
const METHOD =
  /^\s*(?:(?:async|static|public|private|protected|get|set)\s+)*[\w$]+\s*\([^]*\)\s*(?::[^{=]*)?$/;

/** Same-length copies of `src`: `text` blanks comments; `skel` also blanks string and template contents. */
function mask(src: string): { text: string; skel: string } {
  const text: string[] = [];
  const skel: string[] = [];
  const blank = (c: string) => (c === "\n" ? "\n" : " ");
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (c === "/" && n === "/") {
      while (i < src.length && src[i] !== "\n") {
        text.push(" ");
        skel.push(" ");
        i++;
      }
    } else if (c === "/" && n === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end === -1 ? src.length : end + 2;
      for (; i < stop; i++) {
        text.push(blank(src[i]));
        skel.push(blank(src[i]));
      }
    } else if (c === '"' || c === "'" || c === "`") {
      text.push(c);
      skel.push(c);
      i++;
      while (i < src.length && src[i] !== c) {
        if (src[i] === "\\") {
          text.push(src[i]);
          skel.push(" ");
          i++;
        }
        if (i < src.length) {
          text.push(src[i]);
          skel.push(blank(src[i]));
          i++;
        }
      }
      if (i < src.length) {
        text.push(c);
        skel.push(c);
        i++;
      }
    } else {
      text.push(c);
      skel.push(c);
      i++;
    }
  }
  return { text: text.join(""), skel: skel.join("") };
}

const ENTRIES_WRITTEN =
  /\bcollectionEntry\s*\.\s*(?:updateMany|deleteMany)\s*\(|(?:UPDATE|DELETE\s+FROM)\s+"CollectionEntry"/;
const INVOICE_HELPER =
  /\b(?:detachInvoiceCollectionsRows|detachTenantCollectionsRows|detachCollectionsRowsOfCustomersInvoices)\s*\(/;
const INVOICE_STATE =
  /\binvoiceFollowUpState\s*\.\s*deleteMany\s*\(|DELETE\s+FROM\s+"InvoiceFollowUpState"/;
const CUSTOMER_HELPER = /\b(?:removeCustomerCollectionsRows|moveCustomerCollectionsRows)\s*\(/;
const CUSTOMER_STATE =
  /\bcustomerCollectionState\s*\.\s*deleteMany\s*\(|DELETE\s+FROM\s+"CustomerCollectionState"/;

/** The collections rows are handled when a helper was called, or the entries AND the state rows were written inline. */
function isHandled(kind: DeleteKind, before: string): boolean {
  return kind === "invoice"
    ? INVOICE_HELPER.test(before) || (ENTRIES_WRITTEN.test(before) && INVOICE_STATE.test(before))
    : CUSTOMER_HELPER.test(before) || (ENTRIES_WRITTEN.test(before) && CUSTOMER_STATE.test(before));
}

/** Start offset of the innermost function body that contains `pos` (0 = the file's top level). */
function scopeStart(skel: string, pos: number): number {
  const stack: { open: number; fn: boolean }[] = [];
  let boundary = -1;
  for (let i = 0; i < pos; i++) {
    const c = skel[i];
    if (c === "{") {
      const header = skel.slice(boundary + 1, i);
      const fn =
        !CONTROL.test(header) &&
        (header.includes("=>") || /\bfunction\b/.test(header) || METHOD.test(header));
      stack.push({ open: i, fn });
      boundary = i;
    } else if (c === "}") {
      stack.pop();
      boundary = i;
    } else if (c === ";") boundary = i;
  }
  for (let k = stack.length - 1; k >= 0; k--) if (stack[k].fn) return stack[k].open;
  return 0;
}

export function scanCollectionsDeletes(src: string): DeleteSite[] {
  const { text, skel } = mask(src);
  const hits: { kind: DeleteKind; pos: number }[] = [];

  for (const m of skel.matchAll(/\b(invoice|customer)\s*\.\s*(?:delete|deleteMany)\s*\(/g))
    hits.push({ kind: m[1] as DeleteKind, pos: m.index ?? 0 });

  // Raw SQL counts only inside an executing statement; a bare string that mentions DELETE (a guard's test input) does not.
  for (const m of text.matchAll(/DELETE\s+FROM\s+(?:\w+\.)?"?(Invoice|Customer)"?(?![\w"])/gi)) {
    const pos = m.index ?? 0;
    const statement = text.slice(skel.lastIndexOf(";", pos) + 1, pos);
    if (/\$(?:execute|query)Raw\w*|\.query\s*\(/.test(statement))
      hits.push({ kind: m[1].toLowerCase() as DeleteKind, pos });
  }

  return hits
    .sort((a, b) => a.pos - b.pos)
    .map(({ kind, pos }) => ({
      kind,
      line: text.slice(0, pos).split("\n").length,
      handled: isHandled(kind, text.slice(scopeStart(skel, pos), pos)),
    }));
}
