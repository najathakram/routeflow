import { InvoiceStatus } from "@prisma/client";

/**
 * A split invoice takes the next level of its parent's number: `INV-2026-0042`, then `INV-2026-0042-1`, `-2`.
 * It reserves nothing from the tenant's NumberingSequence, and the sequence's own scans (`^…-(\d+)(?:-R\d+)?$`)
 * never read a `-<n>` suffix as a number of the series. The regulated `-R<i>` sibling suffix stays after it.
 * Owner direction 12-05: "if we split the invoice, it should follow a next level of numbering for each split."
 */

export interface SplitProbeRow {
  id: string;
  invoiceNumber: string;
  status: string;
  createdAt: Date;
}

/** `…-<year>-<seq>-<n>` with an optional `-R<i>`: a split. A base number is `…-<year>-<seq>`. */
const SUB_NUMBER = /-\d{4}-\d+-\d+(?:-R\d+)?$/;
const R_SIBLING = /-R\d+$/;

export const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const isBaseNumber = (n: string): boolean => !SUB_NUMBER.test(n) && !R_SIBLING.test(n);

/**
 * The root of the order's current number family: its first invoice by createdAt then id, whatever its status (a voided
 * root stays the root; numbers are never reused). When every earlier invoice is VOID, a later base-numbered invoice is
 * a re-issue and starts a new family. null: no invoice yet, or every invoice is VOID (the next one takes a fresh base).
 */
export function pickRootNumber(rows: readonly SplitProbeRow[]): string | null {
  const sorted = [...rows].sort(
    (a, b) =>
      a.createdAt.getTime() - b.createdAt.getTime() ||
      Number(R_SIBLING.test(a.invoiceNumber)) - Number(R_SIBLING.test(b.invoiceNumber)) || // a tie: base before its -R sibling
      (a.id < b.id ? -1 : 1),
  );
  if (!sorted.length || sorted.every((r) => r.status === InvoiceStatus.VOID)) return null;
  let root = 0;
  for (let i = 1; i < sorted.length; i++) {
    const earlierAllVoid = sorted.slice(0, i).every((r) => r.status === InvoiceStatus.VOID);
    if (earlierAllVoid && isBaseNumber(sorted[i].invoiceNumber)) root = i;
  }
  return sorted[root].invoiceNumber.replace(R_SIBLING, ""); // never a -R sibling as the root
}

/** 1 + the highest n among `<root>-<n>` and `<root>-<n>-R<i>`; the root is matched literally. */
export function nextSplitIndex(existing: readonly string[], root: string): number {
  const re = new RegExp(`^${escapeRegExp(root)}-(\\d+)(?:-R\\d+)?$`);
  let max = 0;
  for (const num of existing) {
    const m = re.exec(num);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max + 1;
}

/**
 * The number for a NEW invoice of an order that already has one, or null when there is no live root (the caller
 * reserves a base number). Call it INSIDE the creating transaction, after `lockOrderRow`.
 */
export async function nextSplitNumber(
  db: any,
  tenantId: string | null | undefined,
  orderId: string,
): Promise<string | null> {
  if (!tenantId) return null; // never read unscoped: no tenant means no split, the caller reserves a base as before
  const scope = { tenantId };
  const rows: SplitProbeRow[] = await db.invoice.findMany({
    where: { orderId, ...scope },
    select: { id: true, invoiceNumber: true, status: true, createdAt: true },
  });
  const root = pickRootNumber(rows);
  if (!root) return null;
  const family: Array<{ invoiceNumber: string }> = await db.invoice.findMany({
    where: { ...scope, invoiceNumber: { startsWith: `${root}-` } },
    select: { invoiceNumber: true },
  });
  return `${root}-${nextSplitIndex(
    family.map((f) => f.invoiceNumber),
    root,
  )}`;
}
