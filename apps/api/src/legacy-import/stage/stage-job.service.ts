import { InjectQueue } from "@nestjs/bull";
import { Injectable } from "@nestjs/common";
import type { Queue } from "bull";
import { LEGACY_IMPORT_PARSE_JOB, LEGACY_IMPORT_QUEUE } from "./stage-constants";
import type { StageJobData } from "./stage-job";

/** Puts one parse of one batch on the queue. The job carries ids and the one-time token, never the file. */
@Injectable()
export class StageJobService {
  constructor(@InjectQueue(LEGACY_IMPORT_QUEUE) private readonly queue: Queue<StageJobData>) {}

  async enqueue(data: StageJobData): Promise<{ jobId: string }> {
    const job = await this.queue.add(LEGACY_IMPORT_PARSE_JOB, data, {
      // attempts 1: an error is not retried. Bull still re-runs a STALLED job once; that is safe because staging clears
      // the file's own rows first and is idempotent (a re-run gives the same row set).
      attempts: 1,
      removeOnComplete: { age: 24 * 3600 },
      removeOnFail: { age: 48 * 3600 },
    });
    return { jobId: String(job.id) };
  }
}
