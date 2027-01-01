import { HttpException } from "@nestjs/common";
import { API_ERROR_CODES } from "./api-error-codes";
import { createReplay } from "./create-replay";

/** Puts a create's own write, inside the transaction it already opens, under the request's key. */
export type Keyed = (write: (tx: any) => Promise<any>) => (tx: any) => Promise<any>;
/** No key: today's plain write. */
export const unkeyed: Keyed = (write) => write;

type Replay = Parameters<typeof createReplay<any>>[0];

/**
 * W-3715: one rule for every create that takes an optional Idempotency-Key. The look comes before `make` runs, because
 * the first try's own row would fail its checks ("asks more than is left", "requires an APPROVED statement"); `make`
 * then writes through `keyed`, after its own row lock if it takes one, and returns what its transaction returned.
 */
export async function keyedCreate(
  o: Omit<Replay, "conflict" | "gone"> & {
    /** What the first try saved, for the two refusals: "estimate". */
    what: string;
    /** How the 409 names that row: "savedEstimateId". */
    idField: string;
    codes?: { conflict: Replay["conflict"]["code"]; gone: Replay["gone"]["code"] };
    make: (keyed: Keyed) => Promise<any>;
    /** Read after the write, in its transaction, and kept with the key; a repeat gets it back through `load`. */
    keep?: (created: any, tx: any) => unknown;
    /** Runs on a committed first try found again, for what it had left to do. */
    finish?: (saved: any) => Promise<any>;
  },
): Promise<any> {
  if (!o.key) return o.make(unkeyed);
  const replay = createReplay<any>({
    ...o,
    conflict: {
      code: o.codes?.conflict ?? API_ERROR_CODES.CREATE_KEY_CONFLICT,
      idField: o.idField,
      message: `Your first try saved the ${o.what}, so these changes were not saved.`,
    },
    gone: {
      code: o.codes?.gone ?? API_ERROR_CODES.CREATE_REPLAY_TARGET_REMOVED,
      message: `The ${o.what} your first try saved has since been removed.`,
    },
  });
  const saved = await replay.before();
  if (saved) return o.finish ? { ...(await o.finish(saved)), replayed: true } : saved;
  let wrote = false;
  const keyed: Keyed = (write) => (tx) =>
    replay.inTx(tx, async () => {
      const created = await write(tx);
      wrote = true;
      return { ...created, more: await o.keep?.(created, tx) };
    });
  // The first try may commit between the look and a check of `make`, which then refuses: look once more. An error
  // after this request's own write (its email failed) is its own, and so is one no second look can follow.
  const made = await o.make(keyed).catch(async (err) => {
    const late = wrote
      ? null
      : await replay.before().catch((e) => {
          throw e instanceof HttpException ? e : err;
        });
    if (late) return { late };
    throw err;
  });
  // A first try found here finishes its own request, which is still running.
  if (made.late) return made.late;
  if (made.twin) return replay.replay(made.twin);
  const { more: _more, ...created } = made;
  return created;
}
