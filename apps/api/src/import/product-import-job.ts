import { HttpException } from "@nestjs/common";
import type { ImportCostIsPer, ImportCostRowAnswers } from "@routeflow/types";
import { API_ERROR_CODES } from "../common/api-error-codes";

/** SA-823 section 5 (row 655): a regrouping product import that is too slow for one HTTP request runs as a background job. */
export const PRODUCT_IMPORT_QUEUE = "product-import";

/**
 * The most REGROUPING Family rows an apply runs inside the request. Measured on the DB lane at b0bdd2bb3: about 95 ms per
 * regrouped row (200 rows = 19 s), so 2,500 rows would be about 4 minutes against the 60 s line. 200 rows keeps a request
 * near 20 s; a larger apply is queued and the caller polls the job. A preview is always synchronous.
 */
export const IMPORT_FAMILY_SYNC_MAX_ROWS = 200;

/**
 * B980 (no server text in the UI): a failed job carries one of these CODES, never a message. The web maps the closed set
 * to fixed copy; anything else is IMPORT_JOB_FAILED.
 */
export const PRODUCT_IMPORT_JOB_ERROR_CODES: readonly string[] = [
  API_ERROR_CODES.READ_ONLY,
  API_ERROR_CODES.IMPORT_FAMILY_TOO_MANY_ROWS,
  API_ERROR_CODES.IMPORT_FAMILY_PRICING_ON,
  API_ERROR_CODES.IMPORT_JOB_FAILED,
];

/** The job error code for a thrown value: the code of an HTTP refusal when it is a known one, else the generic code. */
export function productImportJobErrorCode(e: unknown): string {
  if (e instanceof HttpException) {
    const body = e.getResponse();
    const code =
      typeof body === "object" && body !== null ? (body as { code?: unknown }).code : undefined;
    if (typeof code === "string" && PRODUCT_IMPORT_JOB_ERROR_CODES.includes(code)) return code;
  }
  return API_ERROR_CODES.IMPORT_JOB_FAILED;
}

/** The code a stored failure reason stands for (the processor throws Error(code)); anything else is generic. */
export function productImportJobReasonCode(reason: string | undefined): string {
  return reason && PRODUCT_IMPORT_JOB_ERROR_CODES.includes(reason)
    ? reason
    : API_ERROR_CODES.IMPORT_JOB_FAILED;
}

/** How a products import runs (`ImportService.importProducts`). */
export interface ProductImportOptions {
  dryRun?: boolean;
  fileName?: string;
  /** W-3297: is the Cost column per box or per piece on boxed products? Not given: as written. */
  costIsPer?: ImportCostIsPer;
  /** W-3297: the products answered on their own. */
  costRows?: ImportCostRowAnswers;
  /** The HTTP apply sets this: a regrouping apply over IMPORT_FAMILY_SYNC_MAX_ROWS is queued instead of run inline. */
  allowBackground?: boolean;
  /** W-1504 R9: the platform admin running the import under impersonation; carried onto its audit rows. */
  impersonatedBy?: string | null;
  /** Rows walked so far / total (the background job reports it as progress). */
  onProgress?: (done: number, total: number, counts: ProductImportJobCounts) => void;
}

export interface ProductImportJobData {
  tenantId: string;
  userId: string;
  /** W-1504 R9: the platform admin who started the apply under impersonation; the job's audit rows name it. */
  impersonatedBy?: string | null;
  fileName?: string;
  /** W-3297: the answer to the cost question, so the job reads the file as its preview did. */
  costIsPer?: ImportCostIsPer;
  costRows?: ImportCostRowAnswers;
  /** The uploaded CSV (<= 10 MB), base64. The job re-plans live from it, exactly like a synchronous apply. */
  fileBase64: string;
}

export interface ProductImportJobCounts {
  created: number;
  updated: number;
  unchanged: number;
  skipped: number;
}

export type ProductImportJobState = "queued" | "running" | "done" | "failed";

export interface ProductImportJobStatus {
  id: string;
  state: ProductImportJobState;
  /** 0-100, rows walked so far. */
  progress: number;
  /** Rows created / updated / unchanged / skipped so far (kept in the progress data, so a failed job still shows them). */
  counts?: ProductImportJobCounts;
  /** The same body a synchronous apply returns (counts, rows, skippedRows, warnings, families), when done. */
  result?: unknown;
  /** One of PRODUCT_IMPORT_JOB_ERROR_CODES, never a message. */
  errorCode?: string;
}
