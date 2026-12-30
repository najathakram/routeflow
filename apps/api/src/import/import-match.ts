import type { PrismaService } from "../prisma/prisma.service";
import { excludeWalkIn } from "../customers/walk-in-protected";
import { normalizeExpenseRef } from "./expense-duplicate-pairing";

/** Lowercase + collapse whitespace: two names with the same key are the same name. */
export function normalizeNameKey(name: string): string {
  return name.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * W-3479: the customer a file row names, by the WHOLE name. `null` = nobody, and no stored name resembles it, so the
 * caller may make the customer. A `refusal` = the row is unclear: the caller writes nothing and reports it.
 * `madeByThisFile`: customers this same upload made. The file itself tells those apart, so they are no lookalikes.
 */
export async function findImportCustomer(
  prisma: PrismaService,
  name: string,
  madeByThisFile: ReadonlySet<string>,
): Promise<{ id: string } | { refusal: string } | null> {
  const spellings = [...new Set([name, name.replace(/\s+/g, " ")])];
  const found = await prisma.forTenant().customer.findMany({
    where: excludeWalkIn({
      OR: spellings.map((s) => ({ businessName: { contains: s, mode: "insensitive" as const } })),
    }),
    select: { id: true, businessName: true, deletedAt: true },
  });
  const live = found.filter((c) => !c.deletedAt);
  const sameName = (c: { businessName: string }) =>
    normalizeNameKey(c.businessName) === normalizeNameKey(name);
  const whole = live.some(sameName) ? live.filter(sameName) : found.filter(sameName);
  if (whole.length === 1) return { id: whole[0].id };
  if (whole.length > 1)
    return {
      refusal: `${whole.length} customers are called "${name}", so we can't tell which one this is. Give one of them another name, then import this row again`,
    };
  const alike = live.filter((c) => !madeByThisFile.has(c.id)).map((c) => `"${c.businessName}"`);
  if (alike.length === 0) return null;
  const more = alike.length > 3 ? ` or ${alike.length - 3} more` : "";
  return {
    refusal: `no customer is called "${name}". Did you mean ${alike.slice(0, 3).join(" or ")}${more}? Nothing was imported for it. Write the full name in the file, or add "${name}" as a customer first`,
  };
}

/** W-3479: why a row naming `name` may not touch an invoice of `owner`, or null when it is the same customer. */
export function otherCustomerReason(owner: { businessName: string }, name: string): string | null {
  return normalizeNameKey(owner.businessName) === normalizeNameKey(name)
    ? null
    : `this invoice belongs to "${owner.businessName}", not "${name}". Nothing was changed. Fix the name or the number in the file`;
}

/** A payment that was there before this upload. */
export interface EarlierPayment {
  amount: number;
  method: string;
  createdAt: Date;
  /** Its reference, "" when it has none or we can't tell. */
  ref: string;
}

/**
 * The reference a stored payment names. An import keeps the file's reference in the note, because `reference` may hold
 * the source system's payment ID. An old row doesn't say where it came from: only an equal pair is surely a reference.
 */
export function earlierPaymentRef(p: {
  reference: string | null;
  notes: string | null;
  recordedVia: string | null;
}): string {
  const imported =
    p.recordedVia === "IMPORT" || (p.recordedVia === null && p.reference !== p.notes);
  if (!imported) return normalizeExpenseRef(p.reference);
  return p.recordedVia === null ? "" : normalizeExpenseRef(p.notes);
}

/**
 * W-2055: which earlier payment a file row without a payment ID repeats, or -1. Same cents and method within a day, and
 * not two different references: a reference corrected to blank, here or in the file, never pays twice. The equal
 * reference comes first, then one that no other row of the file names (`fileRefs`).
 */
export function repeatedPaymentIndex(
  earlier: readonly EarlierPayment[],
  row: EarlierPayment,
  fileRefs: ReadonlySet<string>,
): number {
  const same = earlier.map(
    (p) =>
      Math.abs(p.amount - row.amount) < 0.005 &&
      p.method === row.method &&
      Math.abs(p.createdAt.getTime() - row.createdAt.getTime()) <= 86_400_000,
  );
  const pick = (fits: (p: EarlierPayment) => boolean) =>
    earlier.findIndex((p, i) => same[i] && fits(p));
  const equal = pick((p) => p.ref === row.ref);
  if (equal !== -1) return equal;
  const oneBlank = (p: EarlierPayment) => !p.ref || !row.ref;
  const free = pick((p) => oneBlank(p) && !fileRefs.has(p.ref));
  return free !== -1 ? free : pick(oneBlank);
}
