import type { Logger } from "@nestjs/common";
import type { Queue } from "bull";

/**
 * Queues one account-mail job so the reply to the request is the same for every request. The job carries only the
 * request's own inputs; everything else (lookups, token writes, sends) happens in the job. One attempt, and the job is
 * removed whether it ends well or not, so nothing stays in Redis. A queue error is logged with the job name only and
 * never reaches the caller.
 */
export async function enqueueAddressRequest(
  queue: Pick<Queue, "add"> | undefined,
  jobName: string,
  data: Record<string, unknown>,
  logger: Pick<Logger, "error">,
): Promise<void> {
  try {
    if (!queue) throw new Error("queue not available");
    await queue.add(jobName, data, { attempts: 1, removeOnComplete: true, removeOnFail: true });
  } catch {
    logger.error(`Could not queue the ${jobName} job.`);
  }
}
