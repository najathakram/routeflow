import type { Logger } from "@nestjs/common";

/**
 * REG-B131: what is due in this business but belongs to a removed customer never runs. Without this count such a day
 * logs exactly like a day with nothing due. It feeds log lines only, so an error in it costs no order or invoice.
 */
export async function countSuppressedByRemoval(
  table: { count: (args: any) => Promise<number> },
  due: object,
  logger: Logger,
  tenantId: string,
  what: string,
): Promise<number> {
  const where = { ...due, customer: { deletedAt: { not: null } } };
  const n = (await table.count({ where }).catch(() => 0)) ?? 0;
  if (n > 0)
    logger.warn(`[tenant:${tenantId}] REG-B131: ${n} ${what} suppressed — customer removed`);
  return n;
}
