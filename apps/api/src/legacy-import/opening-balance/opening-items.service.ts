import { createHash, randomUUID } from "crypto";
import type { MigrationSource } from "@prisma/client";
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { NOT_WALK_IN_WHERE } from "../../customers/walk-in-protected";
import { FeatureConfigService } from "../../billing/feature-config.service";
import { tenantTodayDay } from "../../common/calendar-date";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import { advisoryXactLock } from "../../common/db-locks";
import { resolveZone } from "../../common/tenant-time-zone";
import { PrismaService } from "../../prisma/prisma.service";
import { docNumberProbe, normaliseDocNumber } from "../adapters/sign-class";
import { normalizeCustomerName } from "../bind";
import { LegacyParseError } from "../parse/legacy-issue";
import { assertNoLiveHolder, cleanFileName } from "../stage/legacy-batch.service";
import { legacyImportEnabled } from "../stage/legacy-import-switch";
import { DEAD_BATCH_STATUSES, LEGACY_SOURCE } from "../stage/stage-constants";
import type { DateOrder } from "../parse/parse-date";
import { dateOnly } from "../stage/stage-rows";
import { attachOpeningBalance, deleteOwnedRows, insertDocuments } from "../stage/document-upsert";
import { STAGE_ISSUE_CODES, type StageIssueInput } from "../stage/stage-types";
import {
  OPEN_ITEM_ISSUE_CODES,
  readOpenItems,
  type OpenItemsRead,
  type SourceAmount,
} from "./open-items-profile";
import { reconcileOpenItems, signedCents, type OpenItemsReconcile } from "./open-items-reconcile";
import { toOpenItemRow } from "./open-items-rows";
import { bindOpeningCustomers } from "./opening-binding";

/** IF-3a: the tenant key that turns the opening-balances step on (a config row; unset = off). */
export const OPENING_BALANCES_FEATURE = "import_opening_balances";
export const OPENING_ITEMS_NOTICE = "Staged, not posted: customers do not see this yet";

const dead = [...DEAD_BATCH_STATUSES];

export interface OpeningItemsView {
  batchId: string;
  status: string;
  source: string;
  cutoverDate: string | null;
  staged: number;
  zeroSkipped: number;
  errors: number;
  warnings: number;
  reconcile: OpeningItemsReconcileView;
  notice: string;
}
type OpeningItemsReconcileView = OpenItemsReconcile;

interface OpeningCounts {
  kind: "OPEN_ITEMS";
  zeroSkipped: number;
  /** The file's own amounts, per customer and sign, so the reconcile reads back the same later. */
  sourceAmounts: SourceAmount[];
}

/** Per customer, one debit and one credit amount: the stored source side, summed in cents. */
function compactSource(rows: readonly SourceAmount[]): SourceAmount[] {
  const per = new Map<string, { d: number; c: number }>();
  for (const r of rows) {
    const s = per.get(r.customer) ?? { d: 0, c: 0 };
    const cents = signedCents(r.balance);
    if (cents > 0) s.d += cents;
    else s.c += cents;
    per.set(r.customer, s);
  }
  return [...per.entries()].flatMap(([customer, s]) => [
    ...(s.d ? [{ customer, balance: s.d / 100 }] : []),
    ...(s.c ? [{ customer, balance: s.c / 100 }] : []),
  ]);
}

/**
 * IF-3a (PR 4): opening balances, staging only. An admin uploads the old system's open invoices and unapplied credits; each
 * becomes one LegacySalesDocument in the tenant's ONE live opening batch (a re-upload replaces its file), with issue rows
 * and a reconcile. Nothing posts, no customer is made, no money moves. Synchronous: one transaction behind a per-tenant
 * advisory lock, so two uploads at once queue. Every read goes through the tenant-scoped client (another business's id is a
 * 404). Off (404) unless LEGACY_IMPORT_ENABLED is "true" AND the tenant's `import_opening_balances` mode is "on".
 */
/** Each parse failure maps to its own code, by exact match (no prefix test). */
const PARSE_ERROR_CODES: Partial<Record<LegacyParseError["code"], string>> = {
  DATE_ORDER: API_ERROR_CODES.LEGACY_IMPORT_DATE_ORDER,
  DATE_ORDER_CONFLICT: API_ERROR_CODES.LEGACY_IMPORT_DATE_CONFLICT,
};

@Injectable()
export class OpeningItemsService {
  constructor(
    private readonly prisma: PrismaService,
    // FeatureConfigModule is @Global(); the tenant key is a config row, never an addon or plan-flag gate
    private readonly features: FeatureConfigService,
  ) {}

  private async requireOn(): Promise<string> {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) throw new BadRequestException("A tenant context is required.");
    if (!legacyImportEnabled()) throw new NotFoundException();
    const mode = await this.features.getEffectiveMode(tenantId, OPENING_BALANCES_FEATURE);
    if (mode !== "on") throw new NotFoundException();
    return tenantId;
  }

  async upload(
    userId: string,
    input: { cutoverDate?: string; source?: MigrationSource; dateOrder?: DateOrder },
    file: { bytes: Buffer; fileName: string },
  ): Promise<OpeningItemsView> {
    const tenantId = await this.requireOn();
    const source = input.source ?? LEGACY_SOURCE;
    const cutoverDate =
      input.cutoverDate ?? tenantTodayDay((await resolveZone(this.prisma, { tenantId })).zone);
    let read: OpenItemsRead;
    try {
      read = await readOpenItems(file.bytes, { cutoverDate, dateOrder: input.dateOrder });
    } catch (e) {
      if (!(e instanceof LegacyParseError)) throw e;
      throw new BadRequestException({
        code: PARSE_ERROR_CODES[e.code] ?? API_ERROR_CODES.LEGACY_IMPORT_FILE_INVALID,
        message: e.message,
      });
    }
    const sha = createHash("sha256").update(file.bytes).digest("hex");

    const batchId = await this.prisma.tenantTransaction<string>(async (tx: any) => {
      // W-1437: the same per-(tenant, sha) lock addFile takes, first, so a history upload of this file and this upload queue
      // behind each other; then the opening lock, then the batch row below (lock, then batch row).
      await advisoryXactLock(tx, "legacy-import-file", `${tenantId}:${sha}`);
      await advisoryXactLock(tx, "legacy-import-file", `opening-items:${tenantId}`);
      // C8: only a CONFIRMED binding to a live, non-walk-in customer binds (bind/resolve-customer.ts); never a name match.
      // Read inside the lock, so a binding confirmed or removed while this upload waits is the one it sees.
      const customers = await tx.customer.findMany({
        where: { tenantId, deletedAt: null, ...NOT_WALK_IN_WHERE },
        select: { id: true, businessName: true },
      });
      const refs = await tx.importExternalRef.findMany({
        where: {
          tenantId,
          entityType: "CUSTOMER",
          externalSource: source.toLowerCase(),
          confirmedAt: { not: null },
        },
        select: { externalId: true, entityId: true, confirmedAt: true },
      });
      const bindings = bindOpeningCustomers(
        read.items.map((i) => i.customer),
        customers,
        refs.map((r: any) => ({
          sourceCustomerKey: r.externalId,
          customerId: r.entityId,
          confirmed: r.confirmedAt !== null, // the one rule lives in bind/resolve-customer.ts
        })),
      );
      const live = await tx.legacyImportBatch.findFirst({
        where: { tenantId, status: { notIn: dead }, files: { some: { kind: "OPEN_ITEMS" } } },
        select: { id: true, status: true },
      });
      // the one SA-1338 guard 3 copy (stage/legacy-batch.service.ts); the tenant's own opening batch re-taking the same file is no holder
      await assertNoLiveHolder(tx, sha, live?.id);
      if (live?.status === "CONFIRMED") {
        throw new ConflictException({
          code: API_ERROR_CODES.LEGACY_IMPORT_BATCH_STATE,
          message: "The opening balances were already confirmed; add a late item one at a time.",
        });
      }
      const batch = live
        ? await tx.legacyImportBatch.update({
            where: { id: live.id },
            data: { source, cutoverDate: dateOnly(cutoverDate), status: "STAGED" },
          })
        : await tx.legacyImportBatch.create({
            data: {
              source,
              status: "STAGED",
              createdById: userId,
              cutoverDate: dateOnly(cutoverDate),
            },
          });
      const prior = new Map<string, string>(
        (
          await tx.legacySalesDocument.findMany({
            where: { tenantId, batchId: batch.id },
            select: { sourceKey: true, contentHash: true },
          })
        ).map((r: any) => [r.sourceKey, r.contentHash]),
      );
      // this batch's own earlier rows go; its balance on another batch's rows is withdrawn and re-attached below (PR-9)
      await deleteOwnedRows(tx, tenantId, { batchId: batch.id });
      await tx.legacyImportFile.deleteMany({ where: { tenantId, batchId: batch.id } }); // rows and issues cascade
      const fileId = randomUUID();
      await tx.legacyImportFile.create({
        data: {
          id: fileId,
          batchId: batch.id,
          kind: "OPEN_ITEMS",
          adapterKey: "open-items",
          adapterVersion: 1,
          fileName: cleanFileName(file.fileName),
          fileSha256: sha,
          fileBytes: file.bytes.length,
          storageKey: null,
          parseStatus: "STAGED",
          rowCount: read.items.length,
        },
      });

      const issues: StageIssueInput[] = [...read.issues];
      const rows = read.items.map((i) => ({
        item: i,
        row: toOpenItemRow(i, { tenantId, batchId: batch.id, fileId, source }),
      }));
      const hold = new Set<string>();
      const flag = (
        r: (typeof rows)[number],
        code: string,
        message: string,
        severity: "ERROR" | "WARNING" = "ERROR",
      ) => {
        if (severity === "ERROR") hold.add(r.row.id);
        issues.push({
          severity,
          code,
          message,
          recordNo: r.item.recordNo,
          physicalLine: r.item.physicalLine,
          sourceDocKey: r.row.sourceKey,
        });
      };
      if (rows.length > 0) {
        const txnIds = rows.map((r) => r.row.sourceTxnId).filter((x): x is string => x !== null);
        const taken = await tx.legacySalesDocument.findMany({
          where: {
            tenantId,
            source,
            batchId: { not: batch.id },
            OR: [
              { sourceKey: { in: rows.map((r) => r.row.sourceKey) } },
              ...(txnIds.length ? [{ sourceTxnId: { in: txnIds } }] : []),
            ],
          },
          select: {
            id: true,
            batchId: true,
            openingBatchId: true,
            sourceKey: true,
            sourceNumber: true,
            sourceCustomerKey: true,
            sourceTxnSpace: true,
            sourceTxnId: true,
            file: { select: { kind: true } },
          },
        });
        const upsert = {
          at: { tenantId, batchId: batch.id, fileId },
          source,
          linksKnown: read.items.some((i) => i.txnId !== null),
        };
        const otherSource = await tx.legacySalesDocument.findMany({
          where: {
            tenantId,
            source: { not: source },
            batch: { status: { notIn: dead } },
            // R-1442: a superset on the normalised number (an empty OR finds nothing); matched exactly below.
            OR: [...new Set(rows.map((r) => docNumberProbe(r.item.number)))]
              .filter((p) => p !== "")
              .map((p) => ({ sourceNumber: { contains: p, mode: "insensitive" } })),
          },
          select: { sourceNumber: true, sourceCustomerKey: true },
        });
        for (const r of rows) {
          const keyTaken = taken.some(
            (t: any) =>
              t.sourceKey === r.row.sourceKey ||
              (r.row.sourceTxnId !== null &&
                t.sourceTxnSpace === r.row.sourceTxnSpace &&
                t.sourceTxnId === r.row.sourceTxnId),
          );
          const crossSource = otherSource.some(
            (o: any) =>
              normaliseDocNumber(o.sourceNumber ?? "") === normaliseDocNumber(r.item.number) &&
              normalizeCustomerName(o.sourceCustomerKey) === normalizeCustomerName(r.item.customer),
          );
          // PR-9: a history row of this source and key (same customer) is the one row; the balance attaches to it
          const held = taken.find(
            (t: any) => t.sourceKey === r.row.sourceKey && t.file.kind !== "OPEN_ITEMS",
          );
          if (keyTaken && held) {
            // eslint-disable-next-line no-await-in-loop
            const v = await attachOpeningBalance(tx, upsert, held, r.row);
            if (v.kind === "conflict") {
              flag(r, OPEN_ITEM_ISSUE_CODES.OPEN_ITEM_KEY_TAKEN, v.message);
            } else {
              hold.add(r.row.id);
            }
          } else if (keyTaken) {
            flag(
              r,
              OPEN_ITEM_ISSUE_CODES.OPEN_ITEM_KEY_TAKEN,
              `Document ${r.item.number} is already staged by another import, so it was not staged.`,
            );
          } else if (crossSource) {
            flag(
              r,
              STAGE_ISSUE_CODES.OPENING_ITEM_MATCH,
              `Document ${r.item.number} of ${r.item.customer} is already staged from another source, so it was not staged.`,
            );
          }
          if (hold.has(r.row.id)) continue;
          const bound = bindings.get(r.item.customer);
          if (bound?.customerId) r.row.customerId = bound.customerId;
          else if (bound?.issue) flag(r, bound.issue.code, bound.issue.message, "WARNING");
          const before = prior.get(r.row.sourceKey);
          if (before !== undefined && before !== r.row.contentHash) {
            flag(
              r,
              OPEN_ITEM_ISSUE_CODES.OPEN_ITEM_CHANGED,
              `Document ${r.item.number} changed since the last upload; the new figures replace it.`,
              "WARNING",
            );
          }
        }
      }
      const kept = rows.filter((r) => !hold.has(r.row.id)).map((r) => r.row);
      await insertDocuments(
        tx,
        { source, linksKnown: read.items.some((i) => i.txnId !== null), part: "OPENING" },
        kept,
        [],
        1,
      );
      if (issues.length > 0) {
        await tx.legacyImportIssue.createMany({
          data: issues.map((i) => ({
            tenantId,
            batchId: batch.id,
            fileId,
            recordNo: i.recordNo,
            physicalLine: i.physicalLine ?? 0,
            severity: i.severity,
            code: i.code,
            message: i.message,
            sourceDocKey: i.sourceDocKey ?? null,
          })),
        });
      }
      const counts: OpeningCounts = {
        kind: "OPEN_ITEMS",
        zeroSkipped: read.zeroSkipped,
        sourceAmounts: compactSource(read.sourceRows),
      };
      await tx.legacyImportBatch.update({ where: { id: batch.id }, data: { counts } });
      return batch.id as string;
    });
    return this.summary(batchId);
  }

  /** The opening batch's reconcile and issue counts, read back through the tenant-scoped client. */
  async summary(batchId: string): Promise<OpeningItemsView> {
    await this.requireOn();
    const t = this.prisma.forTenant();
    const batch = await t.legacyImportBatch.findFirst({
      where: { id: batchId, files: { some: { kind: "OPEN_ITEMS" } } },
    });
    if (!batch) {
      throw new NotFoundException({
        code: API_ERROR_CODES.LEGACY_IMPORT_BATCH_NOT_FOUND,
        message: "Import not found.",
      });
    }
    const counts = (batch.counts ?? {}) as Partial<OpeningCounts>;
    const staged = await t.legacySalesDocument.findMany({
      where: { OR: [{ batchId }, { openingBatchId: batchId }] },
      select: { sourceCustomerKey: true, kind: true, sourceBalance: true },
    });
    const severity = (s: "ERROR" | "WARNING") =>
      t.legacyImportIssue.count({ where: { batchId, severity: s } });
    return {
      batchId,
      status: batch.status,
      source: batch.source,
      cutoverDate: batch.cutoverDate ? batch.cutoverDate.toISOString().slice(0, 10) : null,
      staged: staged.length,
      zeroSkipped: counts.zeroSkipped ?? 0,
      errors: await severity("ERROR"),
      warnings: await severity("WARNING"),
      reconcile: reconcileOpenItems(
        counts.sourceAmounts ?? [],
        staged.map((r) => ({
          customer: r.sourceCustomerKey,
          balance: (r.kind === "CREDIT_MEMO" ? -1 : 1) * Number(r.sourceBalance ?? 0),
        })),
      ),
      notice: OPENING_ITEMS_NOTICE,
    };
  }

  /** The tenant's live opening batch, or null when there is none yet. */
  async current(): Promise<OpeningItemsView | null> {
    await this.requireOn();
    const live = await this.prisma.forTenant().legacyImportBatch.findFirst({
      where: { status: { notIn: dead }, files: { some: { kind: "OPEN_ITEMS" } } },
      select: { id: true },
    });
    return live ? this.summary(live.id) : null;
  }
}
