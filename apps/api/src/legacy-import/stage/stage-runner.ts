import { ForbiddenException, Injectable, Logger } from "@nestjs/common";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import { PrismaService } from "../../prisma/prisma.service";
import { StorageService } from "../../storage/storage.service";
import { FILE_ENCODING_MESSAGE } from "../parse/decode-bytes";
import { LegacyParseError } from "../parse/legacy-issue";
import { allowedDateOrder, type DateOrder } from "../parse/parse-date";
import { fileBlockedMessage } from "../adapters/read-sales-file";
import { readStoredSalesFile } from "./read-stored-file";
import { jobTokenMatches, type StageJobData } from "./stage-job";
import {
  BatchNotParsingError,
  STAGE_ISSUE_CODES,
  type StageFileOutcome,
  type StageIssueInput,
} from "./stage-types";
import { LEGACY_SOURCE } from "./stage-constants";
import { deleteOwnedRows, lockBusiness } from "./document-upsert";
import { StageWriter } from "./stage-writer";

const refused = () =>
  new ForbiddenException({
    code: API_ERROR_CODES.LEGACY_IMPORT_JOB_REFUSED,
    message: "The import job does not belong to this business.",
  });

export interface RunTotals extends StageFileOutcome {
  files: number;
  failedFiles: number;
}

/**
 * W-1437 A3: the body of the history-import staging job. Runs inside the job's tenant context (the processor sets it).
 *
 * Refusal order, before any read of the files or any write (T18, SA-1507 rule 5): the batch must be this tenant's, be
 * PARSING, and carry a job token whose hash matches. A refused job writes nothing. Every write of the six guarded tables
 * is inside `prisma.tenantTransaction` (SA-1338 guard 1); the terminal status and the token clearing share one
 * transaction, and the status change is a compare-and-set so a batch removed meanwhile is never revived.
 */
@Injectable()
export class StageRunner {
  private readonly logger = new Logger(StageRunner.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly writer: StageWriter,
  ) {}

  async run(data: StageJobData): Promise<RunTotals> {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId || tenantId !== data.tenantId) throw refused();
    const batch = await this.prisma.forTenant().legacyImportBatch.findFirst({
      where: { id: data.batchId },
      select: { id: true, status: true, jobTokenHash: true, cutoverDate: true },
    });
    if (!batch || batch.status !== "PARSING" || !jobTokenMatches(batch.jobTokenHash, data.token)) {
      throw refused();
    }
    const cutoverDate = batch.cutoverDate ? batch.cutoverDate.toISOString().slice(0, 10) : null;
    const files = await this.prisma.forTenant().legacyImportFile.findMany({
      where: { batchId: batch.id },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true, storageKey: true },
    });

    const totals: RunTotals = {
      stored: 0,
      lines: 0,
      duplicates: 0,
      held: 0,
      matched: 0,
      files: files.length,
      failedFiles: 0,
    };
    try {
      for (const [i, f] of files.entries()) {
        // eslint-disable-next-line no-await-in-loop
        const outcome = await this.stageOne(
          tenantId,
          batch.id,
          f,
          cutoverDate,
          allowedDateOrder(data.dateOrder),
        );
        if (outcome === null) {
          totals.failedFiles += 1;
        } else {
          for (const k of ["stored", "lines", "duplicates", "held", "matched"] as const) {
            totals[k] += outcome[k];
          }
        }
        // eslint-disable-next-line no-await-in-loop
        await this.setProgress(batch.id, Math.round(((i + 1) * 95) / files.length));
      }
    } catch (e) {
      if (e instanceof BatchNotParsingError) {
        // SA-1343 (g): the batch was removed under the job. Its chunk wrote nothing; there is nothing to finish.
        this.logger.log(
          `legacy-import batch ${batch.id} was removed while it was being read; the job stopped`,
        );
        return totals;
      }
      await this.finish(tenantId, batch.id, "FAILED", { ...totals, error: "UNEXPECTED" });
      this.logger.error(`legacy-import batch ${batch.id} failed: ${(e as Error).message}`);
      throw e;
    }
    const status = files.length > 0 && totals.failedFiles === files.length ? "FAILED" : "STAGED";
    await this.finish(tenantId, batch.id, status, totals);
    return totals;
  }

  /** One file: null when the file as a whole was refused (nothing of it is stored). */
  private async stageOne(
    tenantId: string,
    batchId: string,
    file: { id: string; storageKey: string | null },
    cutoverDate: string | null,
    dateOrder?: DateOrder,
  ): Promise<StageFileOutcome | null> {
    const at = { tenantId, batchId, fileId: file.id };
    await this.setFile(file.id, { parseStatus: "PARSING" });
    const refuse = async (code: string, message: string, line: number | null): Promise<null> => {
      const issue: StageIssueInput = {
        severity: "ERROR",
        code,
        message,
        recordNo: null,
        physicalLine: line,
      };
      await this.writer.stageFile({
        ...at,
        cutoverDate,
        documents: [],
        issues: [issue],
        source: LEGACY_SOURCE,
        linksKnown: false,
        heartbeat: true,
      });
      await this.setFile(file.id, { parseStatus: "FAILED" });
      return null;
    };
    if (!file.storageKey) {
      return refuse(STAGE_ISSUE_CODES.FILE_REFUSED, "The stored file is missing.", null);
    }
    let read;
    let encoding;
    try {
      const key = file.storageKey;
      ({ read, encoding } = await readStoredSalesFile(() => this.storage.downloadStream(key), {
        dateOrder,
      }));
    } catch (e) {
      if (e instanceof LegacyParseError) {
        // support trail only: the parser's code and the batch id, never a file name, a cell or a message from the file
        this.logger.warn(`Import file refused by the reader: ${e.code} (batch ${batchId})`);
        return refuse(STAGE_ISSUE_CODES.FILE_REFUSED, e.message, e.physicalLine);
      }
      throw e;
    }
    const issues: StageIssueInput[] = [...read.issues];
    if (encoding === "windows-1252") {
      issues.push({
        severity: "WARNING",
        code: STAGE_ISSUE_CODES.FILE_ENCODING,
        message: FILE_ENCODING_MESSAGE,
        recordNo: null,
        physicalLine: null,
      });
    }
    if (read.blocked) {
      issues.push({
        severity: "ERROR",
        code: STAGE_ISSUE_CODES.FILE_BLOCKED,
        message: fileBlockedMessage(read.blockReasons),
        recordNo: null,
        physicalLine: null,
      });
    }
    const outcome = await this.writer.stageFile({
      ...at,
      cutoverDate,
      documents: read.documents,
      issues,
      source: LEGACY_SOURCE,
      linksKnown: read.linksKnown,
      heartbeat: true,
    });
    if (outcome.failed) {
      // SA-1346 (M1): the writer failed this file (a coded issue says why); nothing of it is stored
      await this.setFile(file.id, { parseStatus: "FAILED" });
      return null;
    }
    await this.setFile(file.id, {
      parseStatus: read.blocked ? "FAILED" : "STAGED",
      adapterKey: read.adapterKey,
      adapterVersion: read.adapterVersion,
      rowCount: read.lineCount,
    });
    return read.blocked ? null : outcome;
  }

  private setFile(id: string, data: Record<string, unknown>): Promise<unknown> {
    return this.prisma.tenantTransaction((tx: any) =>
      tx.legacyImportFile.updateMany({ where: { id }, data }),
    );
  }

  private setProgress(id: string, progress: number): Promise<unknown> {
    return this.prisma.tenantTransaction((tx: any) =>
      tx.legacyImportBatch.updateMany({
        where: { id, status: "PARSING" },
        data: { progress, updatedAt: new Date() },
      }),
    );
  }

  /**
   * The terminal write: status, counts and the token's clearing in ONE transaction; a compare-and-set on PARSING.
   * SA-1346 (B1): a batch that ends FAILED owns no document. The documents go in the same transaction and only when this
   * write flipped the batch, so a dead batch never keeps a source key that a retry's writer would then read as "already
   * staged". Issues and files stay, so staff can read why it failed and a retry can upload the file again.
   */
  private finish(
    tenantId: string,
    id: string,
    status: "STAGED" | "FAILED",
    counts: object,
  ): Promise<unknown> {
    return this.prisma.tenantTransaction(async (tx: any) => {
      if (status === "FAILED") await lockBusiness(tx, tenantId); // business lock, then the batch row
      const flipped = await tx.legacyImportBatch.updateMany({
        where: { id, status: "PARSING" },
        data: { status, counts, progress: status === "STAGED" ? 100 : 0, jobTokenHash: null },
      });
      if (status === "FAILED" && flipped.count === 1) {
        await deleteOwnedRows(tx, tenantId, { batchId: id });
      }
      return flipped;
    });
  }
}
