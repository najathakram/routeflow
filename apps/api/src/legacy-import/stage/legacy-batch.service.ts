import { createHash, randomUUID } from "crypto";
import { createReadStream } from "fs";
import type { LegacyImportBatchStatus } from "@prisma/client";
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import { advisoryXactLock } from "../../common/db-locks";
import { PrismaService } from "../../prisma/prisma.service";
import { StorageService } from "../../storage/storage.service";
import {
  DEAD_BATCH_STATUSES,
  ISSUE_PAGE_SIZE,
  LEGACY_SOURCE,
  MAX_FILES_PER_BATCH,
  STALE_PARSING_MS,
} from "./stage-constants";
import { hashJobToken, newJobToken } from "./stage-job";
import { StageJobService } from "./stage-job.service";
import { summarizeBatchFiles } from "./stage-summary";
import { EMPTY_FILE_MESSAGE } from "../parse/staff-wording";
import { STAGE_ISSUE_CODES, type FileSummary } from "./stage-types";
import { dateOnly } from "./stage-rows";
import type { DateOrder } from "../parse/parse-date";
import { issueCsvHeaderLine, issueCsvLine } from "./issues-csv";
import { contributedBy } from "./document-upsert";
import {
  deleteStagedRowsGuarded,
  documentKeptForOthers,
  keptForOthersMessage,
  nothingPosted,
} from "./batch-removal";

const dead: LegacyImportBatchStatus[] = [...DEAD_BATCH_STATUSES];

const notFound = () =>
  new NotFoundException({
    code: API_ERROR_CODES.LEGACY_IMPORT_BATCH_NOT_FOUND,
    message: "Import not found.",
  });

/** W-1437 staff wording: one source per sentence this service says twice. Text only; the codes are unchanged. */
const ADD_AFTER_START_MESSAGE = "This import has started. To add files, start a new import.";
const NOT_STAGED_MESSAGE = "This import isn't ready to confirm yet.";

const wrongState = (message: string) =>
  new ConflictException({ code: API_ERROR_CODES.LEGACY_IMPORT_BATCH_STATE, message });

/**
 * A client-supplied file name as stored: control characters removed (a NUL cannot be stored in a Postgres text column and
 * made the upload a 500), trimmed, cut to 200, and a plain name when nothing is left.
 */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/g;
export function cleanFileName(name: string): string {
  const cleaned = String(name ?? "")
    .replace(CONTROL_CHARACTERS, "")
    .trim()
    .slice(0, 200);
  return cleaned || "file.csv";
}

/** The SHA-256 of a file on disk, streamed (never read whole). */
export function hashFileOnDisk(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(path)
      .on("data", (c) => h.update(c))
      .on("error", reject)
      .on("end", () => resolve(h.digest("hex")));
  });
}

/**
 * SA-1338 guard 3, the one copy: no other live batch of this tenant holds a file with this SHA-256. The caller holds
 * the per-(tenant, sha) advisory lock in the same transaction. `exceptBatchId` is the batch asking (a restart, or the
 * tenant's own opening batch taking the same file again). The opening-items upload calls this same function.
 */
export async function assertNoLiveHolder(
  tx: any,
  sha: string,
  exceptBatchId?: string,
): Promise<void> {
  const held = await tx.legacyImportFile.findFirst({
    where: {
      fileSha256: sha,
      batch: { status: { notIn: dead } },
      ...(exceptBatchId ? { batchId: { not: exceptBatchId } } : {}),
    },
    select: { batchId: true },
  });
  if (held) {
    throw new ConflictException({
      code: API_ERROR_CODES.LEGACY_IMPORT_DUPLICATE_FILE,
      message: "You've already uploaded this file. Open that import instead.",
      batchId: held.batchId,
    });
  }
}

export interface BatchView {
  id: string;
  status: string;
  cutoverDate: string | null;
  progress: number;
  counts: unknown;
  createdAt: Date;
  confirmedAt: Date | null;
  files: FileSummary[];
}

/**
 * W-1437 A3: the request side of the history import: create a batch, take files by stream, start the parse, read the
 * batch and its issues, confirm, remove. Every read goes through the tenant-scoped client, so another business's batch id
 * is a plain 404 (SA-1507 R4); every write of the six guarded tables is inside `prisma.tenantTransaction` (SA-1338 guard 1).
 *
 * SA-1338 guard 3: a second LIVE (not removed, not failed) batch of this business may not hold a file with the same
 * SHA-256. The check and the insert share one transaction behind a per-(tenant, sha) advisory lock, so two uploads of one
 * file at the same moment cannot both pass.
 */
@Injectable()
export class LegacyBatchService {
  private readonly logger = new Logger(LegacyBatchService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly jobs: StageJobService,
  ) {}

  private requireTenant(): string {
    const id = this.prisma.getTenantId();
    // the same refusal ExternalRefService gives: a super admin has no business, and `forTenant()` with none reads across
    // all of them. Staged history is one business's data (SA-1346).
    if (!id) throw new BadRequestException("A tenant context is required.");
    return id;
  }

  private async batchOrThrow(id: string) {
    this.requireTenant();
    const batch = await this.prisma.forTenant().legacyImportBatch.findFirst({ where: { id } });
    if (!batch) throw notFound();
    return batch;
  }

  async create(userId: string, input: { cutoverDate?: string }): Promise<BatchView> {
    this.requireTenant();
    const batch = await this.prisma.tenantTransaction<{ id: string }>(async (tx: any) => {
      // S3: one cutover day per business, the live opening batch's. A batch with none takes it (so a document dated
      // after it is held, never stored); a different day is refused.
      const opening = await tx.legacyImportBatch.findFirst({
        where: {
          status: { notIn: dead },
          cutoverDate: { not: null },
          files: { some: { kind: "OPEN_ITEMS" } },
        },
        select: { cutoverDate: true },
      });
      const tenantDay: string | null = opening?.cutoverDate?.toISOString().slice(0, 10) ?? null;
      if (tenantDay && input.cutoverDate && input.cutoverDate !== tenantDay) {
        throw wrongState(`This business's cutover day is ${tenantDay}. Use that day.`);
      }
      const day = input.cutoverDate ?? tenantDay;
      return tx.legacyImportBatch.create({
        data: {
          source: LEGACY_SOURCE,
          status: "UPLOADED",
          createdById: userId,
          cutoverDate: day ? dateOnly(day) : null,
        },
      });
    });
    return this.view(batch.id);
  }

  async list(): Promise<Array<Omit<BatchView, "files">>> {
    this.requireTenant();
    const rows = await this.prisma.forTenant().legacyImportBatch.findMany({
      orderBy: { createdAt: "desc" },
      take: 50,
    });
    return rows.map((b) => this.head(b));
  }

  async view(id: string): Promise<BatchView> {
    const batch = await this.batchOrThrow(id);
    return { ...this.head(batch), files: await summarizeBatchFiles(this.prisma, id) };
  }

  /** Never returns `jobTokenHash`: it does not leave the server. */
  private head(b: any): Omit<BatchView, "files"> {
    return {
      id: b.id,
      status: b.status,
      cutoverDate: b.cutoverDate ? b.cutoverDate.toISOString().slice(0, 10) : null,
      progress: b.progress,
      counts: b.counts,
      createdAt: b.createdAt,
      confirmedAt: b.confirmedAt,
    };
  }

  /** Adds an uploaded file (already on disk) to an UPLOADED batch. Refuses a live duplicate by SHA-256 (guard 3). */
  async addFile(
    batchId: string,
    file: { path: string; originalname: string; size: number },
  ): Promise<{ fileId: string }> {
    const tenantId = this.requireTenant();
    const batch = await this.batchOrThrow(batchId);
    if (batch.status !== "UPLOADED") {
      throw wrongState(ADD_AFTER_START_MESSAGE);
    }
    if (!file.size) {
      throw new BadRequestException({
        code: API_ERROR_CODES.LEGACY_IMPORT_FILE_INVALID,
        message: EMPTY_FILE_MESSAGE,
      });
    }
    const sha = await hashFileOnDisk(file.path);
    const fileId = randomUUID();
    const storageKey = `legacy-import/${tenantId}/${batchId}/${fileId}.csv`;

    await this.prisma.tenantTransaction(async (tx: any) => {
      await advisoryXactLock(tx, "legacy-import-file", `${tenantId}:${sha}`);
      // take the batch row: a conditional touch on UPLOADED. A start that committed first is seen (0 rows),
      // and one that comes after waits for this transaction's row lock (R-402 m2).
      const held0 = await tx.legacyImportBatch.updateMany({
        where: { id: batchId, status: "UPLOADED" },
        data: { updatedAt: new Date() },
      });
      if (held0.count !== 1) {
        throw wrongState(ADD_AFTER_START_MESSAGE);
      }
      await assertNoLiveHolder(tx, sha);
      const count = await tx.legacyImportFile.count({ where: { batchId } });
      if (count >= MAX_FILES_PER_BATCH) {
        throw new BadRequestException({
          code: API_ERROR_CODES.LEGACY_IMPORT_FILE_INVALID,
          message: `An import can hold up to ${MAX_FILES_PER_BATCH} files. Start a new import for the rest.`,
        });
      }
      await tx.legacyImportFile.create({
        data: {
          id: fileId,
          batchId,
          kind: "SALES_LINES",
          adapterKey: "pending",
          adapterVersion: 0,
          fileName: cleanFileName(file.originalname),
          fileSha256: sha,
          fileBytes: file.size,
          storageKey,
        },
      });
    });
    try {
      await this.storage.uploadFromFile(storageKey, file.path, "text/csv");
    } catch (e) {
      await this.prisma.tenantTransaction((tx: any) =>
        tx.legacyImportFile.deleteMany({ where: { id: fileId } }),
      );
      throw e;
    }
    return { fileId };
  }

  /** True when the batch failed with a date-order question among its issues and no file was refused. */
  private async blockedForDateOrder(batchId: string): Promise<boolean> {
    const rows = await this.prisma.forTenant().legacyImportIssue.findMany({
      where: {
        batchId,
        code: { in: ["DATE_ORDER", STAGE_ISSUE_CODES.FILE_REFUSED] },
      },
      select: { code: true },
    });
    return (
      rows.some((r: { code: string }) => r.code === "DATE_ORDER") &&
      !rows.some((r: { code: string }) => r.code === STAGE_ISSUE_CODES.FILE_REFUSED)
    );
  }

  /** UPLOADED -> PARSING by compare-and-set, then the job is queued with the one-time token. */
  async start(
    batchId: string,
    dateOrder?: DateOrder,
  ): Promise<{ batchId: string; status: string }> {
    const tenantId = this.requireTenant();
    const batch = await this.batchOrThrow(batchId);
    // A batch blocked only for date order is answered by a start that carries the chosen order (R-2570).
    const from =
      batch.status === "UPLOADED"
        ? "UPLOADED"
        : batch.status === "FAILED" && dateOrder && (await this.blockedForDateOrder(batchId))
          ? "FAILED"
          : null;
    if (!from) throw wrongState("This import was already started.");
    const shas = [
      ...new Set(
        (
          await this.prisma
            .forTenant()
            .legacyImportFile.findMany({ where: { batchId }, select: { fileSha256: true } })
        ).map((f: { fileSha256: string }) => f.fileSha256),
      ),
    ].sort();
    if (shas.length === 0) {
      throw new BadRequestException({
        code: API_ERROR_CODES.LEGACY_IMPORT_FILE_INVALID,
        message: "Add a file before starting.",
      });
    }
    const token = newJobToken();
    // Every start, first or restart, takes the per-(tenant, sha) locks in sorted order and runs guard 3 in the same
    // transaction as the claim, so a restart can never make two live batches hold one file.
    const claimed = await this.prisma.tenantTransaction<{ count: number }>(async (tx: any) => {
      for (const sha of shas)
        await advisoryXactLock(tx, "legacy-import-file", `${tenantId}:${sha}`);
      for (const sha of shas) await assertNoLiveHolder(tx, sha, batchId);
      return tx.legacyImportBatch.updateMany({
        where: { id: batchId, status: from },
        data: { status: "PARSING", progress: 0, jobTokenHash: hashJobToken(token) },
      });
    });
    if (claimed.count !== 1) throw wrongState("This import was already started.");
    try {
      await this.jobs.enqueue({ tenantId, batchId, token, ...(dateOrder ? { dateOrder } : {}) });
    } catch (e) {
      await this.prisma.tenantTransaction((tx: any) =>
        tx.legacyImportBatch.updateMany({
          where: { id: batchId, status: "PARSING" },
          data: { status: from, jobTokenHash: null },
        }),
      );
      throw e;
    }
    return { batchId, status: "PARSING" };
  }

  async issues(
    batchId: string,
    q: { cursor?: string; severity?: string; fileId?: string },
  ): Promise<{ items: unknown[]; nextCursor: string | null }> {
    await this.batchOrThrow(batchId);
    const rows = await this.prisma.forTenant().legacyImportIssue.findMany({
      where: {
        batchId,
        ...(q.severity === "ERROR" || q.severity === "WARNING" ? { severity: q.severity } : {}),
        ...(q.fileId ? { fileId: q.fileId } : {}),
      },
      orderBy: [{ fileId: "asc" }, { physicalLine: "asc" }, { id: "asc" }],
      take: ISSUE_PAGE_SIZE + 1,
      ...(q.cursor ? { cursor: { id: q.cursor }, skip: 0 } : {}),
    });
    const page = rows.slice(0, ISSUE_PAGE_SIZE);
    return {
      items: page,
      nextCursor: rows.length > ISSUE_PAGE_SIZE ? rows[ISSUE_PAGE_SIZE]!.id : null,
    };
  }

  /** Every issue as CSV lines, page by page (the response streams; no whole list in memory). */
  async *issueCsv(batchId: string): AsyncGenerator<string> {
    await this.batchOrThrow(batchId);
    const names = new Map(
      (
        await this.prisma.forTenant().legacyImportFile.findMany({
          where: { batchId },
          select: { id: true, fileName: true },
        })
      ).map((f) => [f.id, f.fileName]),
    );
    yield issueCsvHeaderLine();
    let cursor: string | undefined;
    for (;;) {
      // eslint-disable-next-line no-await-in-loop
      const rows = await this.prisma.forTenant().legacyImportIssue.findMany({
        where: { batchId },
        orderBy: [{ fileId: "asc" }, { physicalLine: "asc" }, { id: "asc" }],
        take: ISSUE_PAGE_SIZE * 5,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      if (rows.length === 0) return;
      for (const r of rows) {
        yield issueCsvLine({
          fileName: names.get(r.fileId) ?? "",
          physicalLine: r.physicalLine,
          recordNo: r.recordNo,
          severity: r.severity,
          code: r.code,
          sourceDocKey: r.sourceDocKey,
          message: r.message,
        });
      }
      cursor = rows[rows.length - 1]!.id;
    }
  }

  /**
   * STAGED -> CONFIRMED by compare-and-set. Refused (nothing changed) when no document was stored. An overlapping
   * re-export confirms: its duplicates are stored in the earlier batch, not here (C5).
   */
  async confirm(batchId: string): Promise<BatchView> {
    const batch = await this.batchOrThrow(batchId);
    if (batch.status !== "STAGED") throw wrongState(NOT_STAGED_MESSAGE);
    const t = this.prisma.forTenant();
    if ((await t.legacyImportFile.count({ where: { batchId, kind: "OPEN_ITEMS" } })) > 0) {
      throw new ConflictException({
        code: API_ERROR_CODES.LEGACY_IMPORT_OPENING_BATCH,
        message: "Opening balances are posted from the Balances step, not here.",
      });
    }
    const stored = await t.legacySalesDocument.count({ where: contributedBy(batchId) });
    if (stored === 0) {
      throw new ConflictException({
        code: API_ERROR_CODES.LEGACY_IMPORT_NOTHING_STAGED,
        message: "Nothing in this import can be brought in. Check the held items.",
      });
    }
    // C5: a duplicate this batch skipped is stored in the OTHER batch, not here, so it counts once and the confirm
    // goes through. A key is unique per business, so a document is never stored in two batches.
    await this.refuseConfirmedHistory(batchId);
    const claimed = await this.prisma.tenantTransaction<{ count: number }>((tx: any) =>
      tx.legacyImportBatch.updateMany({
        where: { id: batchId, status: "STAGED" },
        data: { status: "CONFIRMED", confirmedAt: new Date(), jobTokenHash: null },
      }),
    );
    if (claimed.count !== 1) throw wrongState(NOT_STAGED_MESSAGE);
    return this.view(batchId);
  }

  /**
   * SA-1343 (c): a document key already bound to a CONFIRMED external ref is history that was already posted; confirming
   * a second copy would post it twice. Convention (B2a writes the binding): source "quickbooks", entity INVOICE or CREDIT_NOTE (a negative document posts as a credit note), external
   * id = the document's source key. Nothing writes `confirmedAt` yet, so in A3 this is a guard that stays quiet.
   */
  private async refuseConfirmedHistory(batchId: string): Promise<void> {
    const t = this.prisma.forTenant();
    let after: string | undefined;
    for (;;) {
      // eslint-disable-next-line no-await-in-loop
      const docs = await t.legacySalesDocument.findMany({
        where: contributedBy(batchId),
        select: { id: true, sourceKey: true },
        orderBy: { id: "asc" },
        take: 1000,
        ...(after ? { cursor: { id: after }, skip: 1 } : {}),
      });
      if (docs.length === 0) return;
      // eslint-disable-next-line no-await-in-loop
      const bound = await t.importExternalRef.findFirst({
        where: {
          externalSource: LEGACY_SOURCE.toLowerCase(),
          entityType: { in: ["INVOICE", "CREDIT_NOTE"] },
          externalId: { in: docs.map((d) => d.sourceKey) },
          confirmedAt: { not: null },
        },
        select: { id: true },
      });
      if (bound) {
        throw new ConflictException({
          code: API_ERROR_CODES.LEGACY_IMPORT_COMMITTED_REF,
          message:
            "Some of these invoices were imported before, so this import can't be confirmed. Remove them from the file and upload it again.",
        });
      }
      after = docs[docs.length - 1]!.id;
    }
  }

  /**
   * Removes a batch that is not confirmed: its staged documents, lines and issues go, its files' stored objects go, and
   * the batch reads DISCARDED (its files stop counting as live, guard 3). A confirmed batch is removed too while nothing
   * of it is posted (C4: `batch-removal.ts`); a batch that is parsing waits for the job (or 30 minutes without its heartbeat, for a lost one). Removing a removed batch is a no-op.
   */
  async remove(batchId: string): Promise<{ id: string; status: string }> {
    const batch = await this.batchOrThrow(batchId);
    if (batch.status === "DISCARDED") return { id: batchId, status: "DISCARDED" };
    if (batch.status === "PARSING" && Date.now() - batch.updatedAt.getTime() < STALE_PARSING_MS) {
      throw wrongState("This import is still being read. Try again when it has finished.");
    }
    const keys: string[] = [];
    const tenantId = this.requireTenant();
    const claimed = await this.prisma.tenantTransaction(async (tx: any) => {
      // the poster's own lock (L-301): a post and a removal of the same business never interleave.
      await advisoryXactLock(tx, "legacy-import-file", `opening-items:${tenantId}`);
      if (!(await nothingPosted(tx, tenantId, batchId))) {
        throw wrongState("Some of this import is already in your books, so it can't be removed.");
      }
      const keptFor = await documentKeptForOthers(tx, tenantId, batchId);
      if (keptFor) {
        throw new ConflictException({
          code: API_ERROR_CODES.LEGACY_IMPORT_DOCUMENT_IN_OTHER_BATCH,
          message: keptForOthersMessage(keptFor),
          batchId:
            keptFor.orderWorks && !keptFor.holderPosted ? (keptFor.batches[0]?.id ?? null) : null,
          batches: keptFor.batches.map((b) => b.id),
          documents: keptFor.documents,
        });
      }
      const flipped = await tx.legacyImportBatch.updateMany({
        // SA-1343 (g): a PARSING batch is flipped only while its job is still silent. The job touches updatedAt in every
        // writer transaction, so a heartbeat that lands after the read above makes this match nothing.
        where: {
          id: batchId,
          status: batch.status,
          ...(batch.status === "PARSING"
            ? { updatedAt: { lt: new Date(Date.now() - STALE_PARSING_MS) } }
            : {}),
        },
        data: { status: "DISCARDED", jobTokenHash: null },
      });
      if (flipped.count !== 1) return false;
      const files = await tx.legacyImportFile.findMany({
        where: { batchId },
        select: { storageKey: true },
      });
      for (const f of files) if (f.storageKey) keys.push(f.storageKey);
      if (!(await deleteStagedRowsGuarded(tx, tenantId, batchId))) {
        throw wrongState("This import changed while it was being removed. Try again.");
      }
      await tx.legacyImportFile.updateMany({ where: { batchId }, data: { storageKey: null } });
      return true;
    });
    if (!claimed) throw wrongState("This import changed while it was being removed. Try again.");
    for (const key of keys) {
      // eslint-disable-next-line no-await-in-loop
      await this.storage.delete(key).catch((e: Error) => {
        this.logger.warn(`legacy-import: could not delete stored file ${key}: ${e.message}`);
      });
    }
    return { id: batchId, status: "DISCARDED" };
  }
}
