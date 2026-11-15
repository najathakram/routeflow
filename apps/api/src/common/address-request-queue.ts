import type { Logger } from "@nestjs/common";
import type { Queue } from "bull";

// Queue and job names, shared by the module registration, the service's injection and its enqueue call. The processors
// keep the same names as literals (the job pin reads them as text); app-module-compile.spec.ts pins that they agree.
export const STAFF_ACCOUNT_MAIL_QUEUE = "staff-account-mail";
export const BUYER_ACCOUNT_MAIL_QUEUE = "buyer-account-mail";
export const SIGNUP_MAIL_QUEUE = "signup-mail";
export const PASSWORD_RESET_JOB = "password-reset";
export const RESEND_VERIFICATION_JOB = "resend-verification";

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

/**
 * Runs one account-mail job. When it throws, logs ONE fixed line (queue, job name, job id and the error's class name) and
 * rethrows the same error. The error's message and the job's data are never logged.
 */
export async function runLoggingFailure<T>(
  logger: Pick<Logger, "error">,
  queueName: string,
  jobName: string,
  jobId: unknown,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (err) {
    const kind = err instanceof Error ? err.constructor.name : typeof err;
    logger.error(`${queueName} ${jobName} job ${String(jobId)} failed (${kind})`);
    throw err;
  }
}
