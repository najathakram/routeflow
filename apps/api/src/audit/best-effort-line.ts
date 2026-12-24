import { Logger } from "@nestjs/common";
import { txConflictState } from "../common/tx-retry";
import { isTxClient } from "../prisma/prisma.service";

const logger = new Logger("history-line");

/**
 * A History line never blocks its change. A failed statement aborts the whole Postgres transaction, so inside one the
 * write runs under a SAVEPOINT. A write conflict is rethrown: the caller's retry re-runs the whole transaction.
 */
export async function bestEffortLine(
  db: any,
  label: string,
  write: () => Promise<unknown>,
): Promise<void> {
  const inTx = isTxClient(db) && typeof db.$executeRaw === "function";
  if (inTx) await db.$executeRaw`SAVEPOINT history_line`;
  try {
    await write();
    if (inTx) await db.$executeRaw`RELEASE SAVEPOINT history_line`;
  } catch (err) {
    if (inTx && txConflictState(err)) throw err;
    if (inTx) await db.$executeRaw`ROLLBACK TO SAVEPOINT history_line`;
    logger.error(`${label}: history line not written: ${(err as Error)?.message}`);
  }
}
