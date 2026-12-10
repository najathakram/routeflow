import { ForbiddenException, Injectable } from "@nestjs/common";
import type { MigrationSource } from "@prisma/client";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import { advisoryXactLock } from "../../common/db-locks";
import { DEFER_TO_HELD_DOCUMENT_CODES } from "./skip-codes";
import { PrismaService } from "../../prisma/prisma.service";
import { MONEY_TOTAL_LIMIT } from "../parse/parse-money";
import { describeChange, documentLinesTotal } from "./document-hash";
import { normalizeCustomerName } from "../bind/customer-score";
import { docNumberProbe, normaliseDocNumber } from "../adapters/sign-class";
import {
  DEAD_BATCH_STATUSES,
  LEGACY_SOURCE,
  STAGE_DOCUMENT_CHUNK,
  STAGE_ISSUE_CHUNK,
} from "./stage-constants";
import { toDocumentRow, toLineRows } from "./stage-rows";
import {
  attachHistoryLines,
  deleteOwnedRows,
  insertDocuments,
  lockBusiness,
  type UpsertContext,
} from "./document-upsert";
import {
  BatchNotParsingError,
  STAGE_ISSUE_CODES,
  type StageDocument,
  type StageFileInput,
  type StageFileOutcome,
  type StageIssueInput,
} from "./stage-types";

interface PendingIssue {
  fileId: string;
  severity: "ERROR" | "WARNING";
  code: string;
  message: string;
  recordNo: number | null;
  physicalLine: number;
  sourceDocKey: string | null;
}

/** Postgres 55P03 (lock_timeout): the business lock was held longer than the wait allows. */
const isLockTimeout = (e: unknown): boolean => {
  const x = e as { code?: string; message?: string; meta?: { code?: string } } | null;
  return x?.meta?.code === "55P03" || x?.code === "55P03" || /55P03/.test(x?.message ?? "");
};
/** How many more times the locked redo of a chunk may wait out a 55P03, and the pause before each (times the count). */
export const LOCKED_REDO_RETRIES = 2;
export const LOCKED_REDO_BACKOFF_MS = 500;

/** Thrown (the transaction rolls back): the chunk skipped a document another batch holds and is redone under the business lock. */
class ChunkNeedsLock extends Error {
  constructor() {
    super("chunk needs the business lock");
    this.name = "ChunkNeedsLock";
  }
}

interface Placement {
  tenantId: string;
  batchId: string;
  fileId: string;
  source: MigrationSource;
  linksKnown: boolean;
}

const refused = () =>
  new ForbiddenException({
    code: API_ERROR_CODES.LEGACY_IMPORT_JOB_REFUSED,
    message: "The import job does not belong to this business.",
  });

function issueRow(at: { tenantId: string; batchId: string }, i: PendingIssue) {
  return {
    tenantId: at.tenantId,
    batchId: at.batchId,
    fileId: i.fileId,
    recordNo: i.recordNo,
    physicalLine: i.physicalLine,
    severity: i.severity,
    code: i.code,
    message: i.message,
    sourceDocKey: i.sourceDocKey,
  };
}

/**
 * W-1437 A3: stages one parsed file as typed, unbound history (SA-1295 stage 1: no money moves, nothing is posted).
 *
 * Every write of the six guarded tables runs inside `prisma.tenantTransaction` (SA-1338 guard 1): the transaction sets the
 * session tenant the database guard checks, so a write lands only in the tenant whose context this runs in. The tenant is
 * checked BEFORE any read (T18): the context must be the batch's tenant, never merely "a tenant".
 *
 * What is stored and what is held (a held document is an issue row, never a table row):
 *  - a document the grouper held, one whose key is not final (`keyFinal === false`, SA-1338 guard 2), one missing its
 *    customer or date, and one dated after the batch's cutover (T11);
 *  - a key already staged with other content (T16): held with a diff, the staged row is never changed;
 *  - a key already staged with the same content: not stored again, a warning (the same batch's own equal lines on an
 *    open-item row are counted present instead, no warning);
 *  - the same key with different content from two files of ONE batch: both are held and neither is stored (T16);
 *  - a linked document (carries its source transaction id) that matches a staged one fills that row's two id columns and
 *    adds no row (T51, SA-1295 A1 C6 rules 2 to 4); a disagreeing match is held, never inserted and never overwritten.
 * Re-running a file (a stalled Bull job) first clears that file's own rows, so the row set is the same every time.
 * Money is the file's own totals, rounded once; nothing is rebuilt from quantity x price.
 */
@Injectable()
export class StageWriter {
  constructor(private readonly prisma: PrismaService) {}

  async stageFile(input: StageFileInput): Promise<StageFileOutcome> {
    const ctxTenant = this.prisma.getTenantId();
    if (!ctxTenant || ctxTenant !== input.tenantId) throw refused();
    const at: Placement = {
      tenantId: input.tenantId,
      batchId: input.batchId,
      fileId: input.fileId,
      source: input.source,
      linksKnown: input.linksKnown,
    };
    const outcome: StageFileOutcome = { stored: 0, lines: 0, duplicates: 0, held: 0, matched: 0 };

    // 1. this file's own earlier rows go (a re-run), then the parser's and the grouper's issues are written
    await this.prisma.tenantTransaction(async (tx: any) => {
      await this.lockIfRows(tx, at); // the holder order: business lock, then the batch row
      await this.touch(tx, at, input.heartbeat);
      const file = await tx.legacyImportFile.findFirst({
        where: { id: at.fileId, batchId: at.batchId },
        select: { id: true },
      });
      if (!file) throw refused();
      await tx.legacyImportIssue.deleteMany({ where: { fileId: at.fileId } });
      await deleteOwnedRows(tx, at.tenantId, { batchId: at.batchId, fileId: at.fileId });
      await this.writeIssues(
        tx,
        at,
        input.issues.map((i) => this.fromInput(at.fileId, i)),
      );
    });

    // 2. classify: only a settled, complete, in-range document is a candidate
    const candidates: StageDocument[] = [];
    const early: PendingIssue[] = [];
    for (const d of input.documents) {
      if (d.held) {
        outcome.held += 1; // the grouper already wrote its issue rows
      } else if (!d.keyFinal || d.customerKey === null || d.issueDate === null) {
        outcome.held += 1;
        early.push(
          this.docIssue(
            at.fileId,
            d,
            "ERROR",
            STAGE_ISSUE_CODES.DOCUMENT_NOT_STORABLE,
            "The document's key, customer or date is not final, so it was not stored.",
          ),
        );
      } else if (input.cutoverDate !== null && d.issueDate > input.cutoverDate) {
        outcome.held += 1;
        early.push(
          this.docIssue(
            at.fileId,
            d,
            "ERROR",
            STAGE_ISSUE_CODES.AFTER_CUTOVER,
            `The document is dated ${d.issueDate}, after the cutover date ${input.cutoverDate}, so it was not stored.`,
          ),
        );
      } else if (Math.abs(documentLinesTotal(d)) >= MONEY_TOTAL_LIMIT) {
        // each line fits its column but together they do not: held with a coded issue, not a raw overflow at the insert
        outcome.held += 1;
        early.push(
          this.docIssue(
            at.fileId,
            d,
            "ERROR",
            STAGE_ISSUE_CODES.DOCUMENT_TOTAL_OUT_OF_RANGE,
            `The lines of document ${d.docNumber} add up to more than a document total can hold, so it was not stored.`,
          ),
        );
      } else {
        candidates.push(d);
      }
    }
    if (early.length > 0) {
      await this.prisma.tenantTransaction(async (tx: any) => {
        await this.touch(tx, at, input.heartbeat);
        await this.writeIssues(tx, at, early);
      });
    }

    // 3. store, a chunk per transaction. `inserted` collects the keys this run attached to ANOTHER batch's rows, committed chunks only
    const inserted: string[] = [];
    for (let i = 0; i < candidates.length; i += STAGE_DOCUMENT_CHUNK) {
      const chunk = candidates.slice(i, i + STAGE_DOCUMENT_CHUNK);
      // eslint-disable-next-line no-await-in-loop
      if (!(await this.storeChunk(at, chunk, input.heartbeat, outcome, inserted))) {
        // eslint-disable-next-line no-await-in-loop
        return this.failFile(at, input.heartbeat, inserted);
      }
    }
    return outcome;
  }

  /**
   * SA-1346 (M1): one chunk in its own transaction. A unique-key error on the insert (another import staged the same key
   * between this chunk's read and its write) aborts the transaction; the chunk is then tried ONCE more in a fresh
   * transaction, which re-reads the keys, so the other import's rows are seen and come out as coded DUPLICATE_DOCUMENT
   * issues. Counters of a failed attempt are thrown away with it. Returns false when the retry hits the key again.
   */
  private async storeChunk(
    at: Placement,
    chunk: readonly StageDocument[],
    heartbeat: boolean | undefined,
    outcome: StageFileOutcome,
    inserted: string[],
  ): Promise<boolean> {
    let locked = false;
    let lockWaits = 0;
    for (let attempt = 1; attempt <= 2;) {
      const attemptOutcome: StageFileOutcome = {
        stored: 0,
        lines: 0,
        duplicates: 0,
        held: 0,
        matched: 0,
      };
      const attemptKeys: string[] = []; // thrown away with a failed attempt, like the counters
      try {
        // eslint-disable-next-line no-await-in-loop
        await this.prisma.tenantTransaction(async (tx: any) => {
          // R-2567 B2: a chunk that skips a document because ANOTHER batch holds it must not race that batch's removal
          // (the removal deletes the very rows this chunk read). It takes the business's `opening-items` lock, the
          // poster's and the remover's, BEFORE its batch row (the order every holder uses), and re-reads under it.
          if (locked) {
            await advisoryXactLock(tx, "legacy-import-file", `opening-items:${at.tenantId}`);
          }
          await this.touch(tx, at, heartbeat);
          await this.stageChunk(tx, at, chunk, attemptOutcome, locked, attemptKeys);
        });
      } catch (e) {
        if (e instanceof ChunkNeedsLock) {
          locked = true; // once: the retry holds the lock, so it never throws this again
          continue;
        }
        // R-2585: ONLY the redo under the business lock waits for it, and a holder can outlast the lock timeout. Two more
        // tries after a short pause; then it fails exactly as before (the error is rethrown, the job fails the batch).
        if (locked && isLockTimeout(e) && lockWaits < LOCKED_REDO_RETRIES) {
          lockWaits += 1;
          // eslint-disable-next-line no-await-in-loop
          await new Promise((r) => setTimeout(r, LOCKED_REDO_BACKOFF_MS * lockWaits));
          continue;
        }
        if ((e as { code?: string } | null)?.code !== "P2002") throw e;
        attempt += 1;
        continue;
      }
      for (const k of ["stored", "lines", "duplicates", "held", "matched"] as const) {
        outcome[k] += attemptOutcome[k];
      }
      inserted.push(...attemptKeys);
      return true;
    }
    return false;
  }

  /**
   * SA-1346 (M1): the file as a whole fails. Whatever earlier chunks stored of it goes (a refused file stores nothing, as
   * `StageFileOutcome` promises), one coded ERROR issue says why, and the outcome carries `failed` so the job counts the
   * file in `failedFiles`. The batch still ends STAGED, or FAILED only when every file failed. `inserted` are the keys this
   * run attached to another batch's rows (W-1890): their lines go too, under the business lock taken before the batch row.
   * A key this run found already present is never withdrawn by it.
   */
  private async failFile(
    at: Placement,
    heartbeat: boolean | undefined,
    inserted: readonly string[],
  ): Promise<StageFileOutcome> {
    await this.prisma.tenantTransaction(async (tx: any) => {
      if (inserted.length > 0) await lockBusiness(tx, at.tenantId);
      else await this.lockIfRows(tx, at);
      await this.touch(tx, at, heartbeat);
      await deleteOwnedRows(tx, at.tenantId, {
        batchId: at.batchId,
        fileId: at.fileId,
        keys: inserted,
      });
      await this.writeIssues(tx, at, [
        {
          fileId: at.fileId,
          severity: "ERROR",
          code: STAGE_ISSUE_CODES.DOCUMENT_STAGED_CONCURRENTLY,
          message:
            "Another import was staging some of the same documents at the same moment, so this file was not stored. Start it again once the other import has finished.",
          recordNo: null,
          physicalLine: 0,
          sourceDocKey: null,
        },
      ]);
    });
    return { stored: 0, lines: 0, duplicates: 0, held: 0, matched: 0, failed: true };
  }

  /**
   * SA-1343 (g): the job's heartbeat and its removal check, one statement. It touches the batch (the removal reads that as
   * "still alive") and matches only while the batch is PARSING; the row lock it takes serialises it with a removal, so a
   * removed batch gets no late write: the statement matches nothing, the transaction rolls back, the job stops.
   */
  /** A file with rows already (a re-run) clears them under the business lock: they may carry another batch's part. */
  private async lockIfRows(tx: any, at: Placement): Promise<void> {
    if ((await tx.legacySalesDocument.count({ where: { fileId: at.fileId } })) > 0) {
      await lockBusiness(tx, at.tenantId);
    }
  }

  private async touch(tx: any, at: Placement, heartbeat: boolean | undefined): Promise<void> {
    if (!heartbeat) return;
    const r = await tx.legacyImportBatch.updateMany({
      where: { id: at.batchId, status: "PARSING" },
      data: { updatedAt: new Date() },
    });
    if (r.count !== 1) throw new BatchNotParsingError(at.batchId);
  }

  private fromInput(fileId: string, i: StageIssueInput): PendingIssue {
    return {
      fileId,
      severity: i.severity,
      code: i.code,
      message: i.message,
      recordNo: i.recordNo,
      physicalLine: i.physicalLine ?? 0,
      sourceDocKey: i.sourceDocKey ?? null,
    };
  }

  private docIssue(
    fileId: string,
    d: StageDocument,
    severity: "ERROR" | "WARNING",
    code: string,
    message: string,
  ): PendingIssue {
    const first = d.lines[0];
    return {
      fileId,
      severity,
      code,
      message,
      recordNo: first?.recordNo ?? null,
      physicalLine: first?.physicalLine ?? 0,
      sourceDocKey: d.sourceKey,
    };
  }

  private async writeIssues(
    tx: any,
    at: { tenantId: string; batchId: string },
    issues: readonly PendingIssue[],
  ): Promise<void> {
    for (let i = 0; i < issues.length; i += STAGE_ISSUE_CHUNK) {
      // eslint-disable-next-line no-await-in-loop
      await tx.legacyImportIssue.createMany({
        data: issues.slice(i, i + STAGE_ISSUE_CHUNK).map((x) => issueRow(at, x)),
      });
    }
  }

  private async stageChunk(
    tx: any,
    at: Placement,
    chunk: readonly StageDocument[],
    outcome: StageFileOutcome,
    locked: boolean,
    insertedKeys: string[],
  ): Promise<void> {
    const existingRows = await tx.legacySalesDocument.findMany({
      where: { source: LEGACY_SOURCE, sourceKey: { in: chunk.map((d) => d.sourceKey) } },
      select: {
        id: true,
        batchId: true,
        fileId: true,
        sourceKey: true,
        sourceNumber: true,
        openingBatchId: true,
        contentHash: true,
        docDate: true,
        sourceCustomerKey: true,
        linesTotal: true,
        kind: true,
        sourceTxnSpace: true,
        sourceTxnId: true,
        file: { select: { kind: true } },
        _count: { select: { lines: true } },
        lines: { where: { lineNo: 1 }, select: { physicalLine: true }, take: 1 },
      },
    });
    const existingByKey = new Map<string, any>(existingRows.map((r: any) => [r.sourceKey, r]));
    const issues: PendingIssue[] = [];
    const docs: ReturnType<typeof toDocumentRow>[] = [];
    const lines: ReturnType<typeof toLineRows> = [];

    const opening = await this.openingItemsOfOtherSources(tx, at, chunk);
    const upsert: UpsertContext = { at, source: at.source, linksKnown: at.linksKnown };
    for (const d of chunk) {
      const row = toDocumentRow(d, at);
      const staged = existingByKey.get(d.sourceKey);

      // IF-3a never-twice rule 1: a document another source already brought in as an open item is held (a row of
      // another source is another row); the same source's open-item row is the one row for this document (PR-9).
      const key = `${normaliseDocNumber(d.docNumber)}|${normalizeCustomerName(d.customerKey ?? "")}`;
      if (opening.has(key)) {
        outcome.held += 1;
        issues.push(
          this.docIssue(
            at.fileId,
            d,
            "ERROR",
            STAGE_ISSUE_CODES.OPENING_ITEM_MATCH,
            `Document ${d.docNumber} was already brought in as an open item, so it was not stored.`,
          ),
        );
        continue;
      }
      if (staged?.file?.kind === "OPEN_ITEMS" && staged.batchId !== at.batchId) {
        // R-2567 B2: a write onto another batch's row never races that batch's removal; redo the chunk under the lock
        if (!locked) throw new ChunkNeedsLock();
        // eslint-disable-next-line no-await-in-loop
        const v = await attachHistoryLines(tx, upsert, staged, d, row, toLineRows(d, row));
        if (v.kind === "attached" || v.kind === "present") {
          // W-1890: both are stored; only the run that inserted the lines may withdraw them if its file fails later
          outcome.stored += 1;
          outcome.lines += d.lines.length;
          if (v.kind === "attached") insertedKeys.push(d.sourceKey);
        } else if (v.kind === "duplicate") {
          outcome.duplicates += 1;
          issues.push(
            this.docIssue(
              at.fileId,
              d,
              "WARNING",
              STAGE_ISSUE_CODES.DUPLICATE_DOCUMENT,
              "The same document is already staged, so it was not stored again.",
            ),
          );
        } else {
          outcome.held += 1;
          issues.push(
            this.docIssue(
              at.fileId,
              d,
              "ERROR",
              v.code ?? STAGE_ISSUE_CODES.OPENING_ITEM_MATCH,
              v.message,
            ),
          );
        }
        continue;
      }

      if (d.sourceTxn) {
        // eslint-disable-next-line no-await-in-loop
        const verdict = await this.matchLinked(tx, at, d, row, staged, issues, outcome);
        if (verdict === "insert") {
          docs.push(row);
          lines.push(...toLineRows(d, row));
        }
        continue;
      }

      if (!staged) {
        docs.push(row);
        lines.push(...toLineRows(d, row));
      } else if (staged.contentHash === row.contentHash) {
        outcome.duplicates += 1;
        issues.push(
          this.docIssue(
            at.fileId,
            d,
            "WARNING",
            STAGE_ISSUE_CODES.DUPLICATE_DOCUMENT,
            "The same document is already staged, so it was not stored again.",
          ),
        );
      } else if (staged.batchId === at.batchId) {
        // one key, two contents, one batch: neither can be trusted. The staged one goes and both are held.
        // eslint-disable-next-line no-await-in-loop
        await tx.legacySalesDocument.deleteMany({ where: { id: staged.id } });
        outcome.held += 1;
        const message = `Two files of this import carry document ${d.docNumber} with different content. Neither was stored.`;
        issues.push(
          this.docIssue(at.fileId, d, "ERROR", STAGE_ISSUE_CODES.DUPLICATE_KEY_CONFLICT, message),
          {
            fileId: staged.fileId,
            severity: "ERROR",
            code: STAGE_ISSUE_CODES.DUPLICATE_KEY_CONFLICT,
            message,
            recordNo: null,
            physicalLine: staged.lines[0]?.physicalLine ?? 0,
            sourceDocKey: d.sourceKey,
          },
        );
      } else {
        outcome.held += 1;
        const diff = describeChange(
          {
            docDate: staged.docDate,
            sourceCustomerKey: staged.sourceCustomerKey,
            linesTotal: staged.linesTotal,
            lineCount: staged._count.lines,
          },
          d,
        );
        issues.push(
          this.docIssue(
            at.fileId,
            d,
            "ERROR",
            STAGE_ISSUE_CODES.DOCUMENT_CHANGED,
            `Document ${d.docNumber} is already staged with other content (${diff}). The staged copy was not changed.`,
          ),
        );
      }
    }

    // R-2581 B1: the gate is the matcher's own verdict, no separate predicate. A chunk that wrote ANY defer-class issue
    // skipped a document because another batch holds it; it must not race that batch's removal. Roll back and redo it
    // under the business lock (nothing of this attempt is kept), and the matcher decides again from what the lock shows.
    if (!locked && issues.some((i) => DEFER_TO_HELD_DOCUMENT_CODES.includes(i.code))) {
      throw new ChunkNeedsLock();
    }
    if (docs.length > 0) {
      await insertDocuments(tx, { ...upsert, part: "HISTORY" }, docs, lines, STAGE_ISSUE_CHUNK);
      outcome.stored += docs.length;
      outcome.lines += lines.length;
    }
    await this.writeIssues(tx, at, issues);
  }

  /**
   * IF-3a: the open items a live opening batch staged under ANOTHER source with one of this chunk's document numbers
   * (PR 2's normalised number, R-1442), as `number|normalised customer` keys. The same source meets the row on the key
   * unique instead. The query is a superset (`docNumberProbe`); the caller's key compare is the exact match.
   */
  private async openingItemsOfOtherSources(
    tx: any,
    at: Placement,
    chunk: readonly StageDocument[],
  ): Promise<Set<string>> {
    const probes = [...new Set(chunk.map((d) => docNumberProbe(d.docNumber)))].filter(
      (p) => p !== "",
    );
    if (probes.length === 0) return new Set();
    const rows = await tx.legacySalesDocument.findMany({
      where: {
        tenantId: at.tenantId,
        source: { not: LEGACY_SOURCE },
        file: { kind: "OPEN_ITEMS" },
        batch: { status: { notIn: [...DEAD_BATCH_STATUSES] } },
        OR: probes.map((p) => ({ sourceNumber: { contains: p, mode: "insensitive" } })),
      },
      select: { sourceNumber: true, sourceCustomerKey: true },
    });
    return new Set(
      rows.map(
        (r: { sourceNumber: string | null; sourceCustomerKey: string }) =>
          `${normaliseDocNumber(r.sourceNumber ?? "")}|${normalizeCustomerName(r.sourceCustomerKey)}`,
      ),
    );
  }

  /**
   * SA-1295 A1 C6 rules 2 to 4. A linked document never inserts a second row for a document already in history: it finds
   * the staged row by its key (number + sign class), checks the date, the customer text and the total, and fills the two
   * id columns. A row whose ids are already filled (from either id space), or any disagreement, is held. Only a row of THIS
   * batch is ever updated (SA-1346 M2): a match in another import is a warning and no write.
   */
  private async matchLinked(
    tx: any,
    at: Placement,
    d: StageDocument,
    row: ReturnType<typeof toDocumentRow>,
    staged: any,
    issues: PendingIssue[],
    outcome: StageFileOutcome,
  ): Promise<"insert" | "done"> {
    const txn = d.sourceTxn as NonNullable<StageDocument["sourceTxn"]>;
    const hold = (message: string) => {
      outcome.held += 1;
      issues.push(
        this.docIssue(at.fileId, d, "ERROR", STAGE_ISSUE_CODES.LINKED_MATCH_CONFLICT, message),
      );
    };
    const sameIds = await tx.legacySalesDocument.findFirst({
      where: { source: LEGACY_SOURCE, sourceTxnSpace: txn.space, sourceTxnId: txn.id },
      select: { sourceKey: true },
    });
    if (sameIds) {
      if (sameIds.sourceKey === d.sourceKey) {
        outcome.duplicates += 1;
        issues.push(
          this.docIssue(
            at.fileId,
            d,
            "WARNING",
            STAGE_ISSUE_CODES.DUPLICATE_DOCUMENT,
            "This transaction id is already staged, so it was not stored again.",
          ),
        );
      } else {
        hold(
          `Transaction ${txn.id} is already staged under another document key. It was not stored.`,
        );
      }
      return "done";
    }
    if (!staged) return "insert";
    if (staged.batchId !== at.batchId) {
      // SA-1346 (M2): a batch writes only its own rows. The matched document belongs to another import (confirmed ones
      // included), so nothing of it is touched, and this file's document is not stored either (the key is taken).
      outcome.held += 1;
      issues.push(
        this.docIssue(
          at.fileId,
          d,
          "WARNING",
          STAGE_ISSUE_CODES.LINKED_MATCH_IN_OTHER_BATCH,
          "This file's transaction ids belong to a document in another import; upload both files in one import to link them.",
        ),
      );
      return "done";
    }
    if (staged.sourceTxnSpace !== null || staged.sourceTxnId !== null) {
      hold(`Document ${d.docNumber} already carries a transaction id. It was not overwritten.`);
      return "done";
    }
    const same =
      staged.docDate.getTime() === row.docDate.getTime() &&
      staged.sourceCustomerKey === row.sourceCustomerKey &&
      Number(staged.linesTotal.toString()) === row.linesTotal;
    if (!same) {
      const diff = describeChange(
        {
          docDate: staged.docDate,
          sourceCustomerKey: staged.sourceCustomerKey,
          linesTotal: staged.linesTotal,
          lineCount: staged._count.lines,
        },
        d,
      );
      hold(`Document ${d.docNumber} does not match the staged one (${diff}). It was not changed.`);
      return "done";
    }
    await tx.legacySalesDocument.update({
      where: { id: staged.id },
      data: {
        sourceTxnSpace: txn.space,
        sourceTxnId: txn.id,
        ...(d.typedKind && staged.kind === "NEGATIVE_UNKNOWN" ? { kind: d.typedKind } : {}),
      },
    });
    outcome.matched += 1;
    return "done";
  }
}
