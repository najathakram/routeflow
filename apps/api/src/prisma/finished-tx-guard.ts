import { Logger } from "@nestjs/common";
import type { PrismaPg } from "@prisma/adapter-pg";

const logger = new Logger("finished-tx-guard");
// Anchored: ROLLBACK TO SAVEPOINT ends nothing.
const END = /^\s*(COMMIT|ROLLBACK)\s*;?\s*$/i;

/**
 * W-3054: refuses a statement that arrives after its transaction ended.
 * Not covered: a statement that arrives after a ROLLBACK TO SAVEPOINT inside a transaction that goes on.
 * The reminder case in finished-tx-guard.db.spec.ts goes red when Prisma refuses it itself: then drop this.
 */
export function refuseAfterEnd(factory: PrismaPg): PrismaPg {
  const connect = factory.connect.bind(factory);
  factory.connect = async () => {
    const adapter = await connect();
    const start = adapter.startTransaction.bind(adapter);
    adapter.startTransaction = async (isolationLevel) => {
      const tx = await start(isolationLevel);
      const { queryRaw, executeRaw, commit, rollback } = tx;
      let ended: string | undefined;
      const refuseIfEnded = () => {
        if (!ended) return;
        logger.warn(`Refused a statement that arrived after its transaction ended (${ended}).`);
        const error = new Error(`Transaction already ended (${ended}): late statement refused.`);
        // P2028 makes the retry helpers run the save again: right after a rollback, a second save after a commit.
        // A plain Error, because Prisma turns a DriverAdapterError into a code no retry helper knows.
        throw ended === "rollback" ? Object.assign(error, { code: "P2028" }) : error;
      };
      tx.queryRaw = async (query) => {
        refuseIfEnded();
        return queryRaw.call(tx, query);
      };
      tx.executeRaw = async (query) => {
        refuseIfEnded();
        // Set before it is sent, not when the answer is back.
        ended = END.exec(query.sql)?.[1].toLowerCase();
        return executeRaw.call(tx, query);
      };
      tx.commit = () => {
        ended ??= "commit";
        return commit.call(tx);
      };
      tx.rollback = () => {
        ended ??= "rollback";
        return rollback.call(tx);
      };
      return tx;
    };
    return adapter;
  };
  return factory;
}
