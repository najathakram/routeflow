import { ConflictException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { advisoryXactLock } from "../common/db-locks";
import type { PrismaService } from "../prisma/prisma.service";

/** W-3827: a customer's short number. Kept upper case and without "#", so "a-104" and "#A-104" are one number. */
export const CUSTOMER_NUMBER_MAX = 20;

/** What staff typed, as it is stored. Empty clears it; anything that is not text is left for the validator. */
export const toCustomerNumber = ({ value }: { value: unknown }) =>
  typeof value === "string" ? value.trim().replace(/^#\s*/, "").toUpperCase() || null : value;

/**
 * The next number of a business, read inside the transaction that inserts the customer: one after its highest, from 1001.
 * The lock is held to the end of that transaction, so two saves at once take two numbers. Only numbers of up to 9 digits
 * count as "highest", so one typed phone number does not carry every later customer with it; such longer ones are
 * stepped over. The migration's fill counts the same way.
 *
 * `after`: the number an import gave its previous row. While that is still the last one, the next follows by two index
 * reads instead of a look at every customer of the business, which a 1,000-row import would repeat 1,000 times.
 */
export async function nextCustomerNumber(
  tx: Pick<Prisma.TransactionClient, "$executeRaw" | "$queryRaw" | "customer">,
  tenantId: string | null,
  after?: string | null,
): Promise<string | null> {
  if (!tenantId) return null;
  await advisoryXactLock(tx, "customer-number", tenantId);
  if (after) {
    const next = String(Number(after) + 1);
    const near = await tx.customer.findMany({
      where: { tenantId, customerNumber: { in: [after, next] } },
      select: { customerNumber: true },
    });
    if (near.length === 1 && near[0].customerNumber === after) return next;
  }
  const [row] = await tx.$queryRaw<{ next: string }[]>`
    WITH h AS (
      SELECT
        GREATEST(1000, MAX("customerNumber"::bigint)
          FILTER (WHERE length("customerNumber") < 10 AND "customerNumber" ~ '^[0-9]+$')) AS top,
        COUNT(*) FILTER (WHERE length("customerNumber") > 9 AND "customerNumber" ~ '^[0-9]+$') AS longer
      FROM "Customer" WHERE "tenantId" = ${tenantId}
    )
    SELECT g.n::text AS "next"
    FROM h, generate_series(h.top + 1, h.top + 1 + h.longer) AS g(n)
    WHERE NOT EXISTS (
      SELECT 1 FROM "Customer" c WHERE c."tenantId" = ${tenantId} AND c."customerNumber" = g.n::text
    )
    ORDER BY g.n LIMIT 1`;
  return row.next;
}

/**
 * Runs `write`, a customer save that sets `customerNumber`, when no other customer of the business has that number. It
 * holds the same lock as a new customer's insert, so neither can take the other's. The business is the customer's own: a
 * super admin may have none chosen.
 */
export async function withFreeCustomerNumber<T>(
  prisma: Pick<PrismaService, "tenantTransaction">,
  { id, tenantId }: { id: string; tenantId: string | null },
  customerNumber: string,
  write: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return prisma.tenantTransaction(async (tx: Prisma.TransactionClient) => {
    await advisoryXactLock(tx, "customer-number", tenantId!);
    const owner = await tx.customer.findFirst({
      where: { tenantId, customerNumber, id: { not: id } },
      select: { businessName: true, deletedAt: true },
    });
    if (owner)
      throw new ConflictException({
        code: API_ERROR_CODES.CUSTOMER_NUMBER_TAKEN,
        message: `Customer number ${customerNumber} belongs to ${owner.businessName}${owner.deletedAt ? " (removed)" : ""}.`,
        customerNumber,
        businessName: owner.businessName,
        removed: owner.deletedAt !== null,
      });
    return write(tx);
  });
}
