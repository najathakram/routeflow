import { MB } from "../../common/upload-limits";

/**
 * The Bull queue of the history-import staging job. The literal is repeated in `@Processor(...)` on purpose: the SA-776
 * job pin (`tenant/tenant-job-pin.spec.ts`) reads decorator literals, and `stage-job.spec.ts` pins the two equal.
 */
export const LEGACY_IMPORT_QUEUE = "legacy-import-stage";
/** The one Bull process name the processor handles. */
export const LEGACY_IMPORT_PARSE_JOB = "parse";

/** Documents written per transaction. One transaction never holds a whole file. */
export const STAGE_DOCUMENT_CHUNK = 250;
/** Issue rows written per `createMany`. */
export const STAGE_ISSUE_CHUNK = 1000;
/** One calendar year per file is the plan (Amendment 1); this is the ceiling, not the aim. */
export const MAX_FILES_PER_BATCH = 20;
/** Per-file upload cap. The upload is streamed to disk and then to storage; it is never held in memory. */
export const MAX_UPLOAD_BYTES = MB(250);
/** Page size of the issue list; the CSV streams every row in pages of this size. */
export const ISSUE_PAGE_SIZE = 200;

/** A batch counts as live while it is neither removed nor failed (SA-1338 guard 3). */
export const DEAD_BATCH_STATUSES = ["DISCARDED", "FAILED"] as const;

/** The one source the history import stages today (`MigrationSource`). */
export const LEGACY_SOURCE = "QUICKBOOKS" as const;

/** A batch stuck in PARSING longer than this may be removed (a lost job must not trap it). */
export const STALE_PARSING_MS = 30 * 60 * 1000;
