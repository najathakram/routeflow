/**
 * W-1437 A3: the staging writer on real Postgres (the six guarded tables, the real tenant guard trigger).
 * T16 (staging half), T11 (staging half), T51, the keyFinal guard (SA-1338 guard 2), the many-year-files batch and the
 * tenant pin (T18's DB half). Every row is synthetic (`acme`); tenants are throwaway `qa-a3-*` tenants.
 *
 * Each case names its wrong value. The red run of the first build (a writer that stores every document and skips key
 * clashes silently) is recorded in the hand-off note.
 */
import { describeDb } from "../../common/testing/db-spec";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import { makeStageHarness, type StageHarness } from "../testing/stage-db-harness";
import { acmeRow, readRows, stageInput } from "../testing/stage-fixtures";
import { StageWriter } from "./stage-writer";
import { summarizeBatchFiles } from "./stage-summary";
import { STAGE_ISSUE_CODES, type StageDocument } from "./stage-types";

describeDb("W-1437 A3 staging writer (real Postgres)", () => {
  let h: StageHarness;
  let writer: StageWriter;
  let A: string;
  let B: string;

  beforeAll(async () => {
    h = await makeStageHarness("writer");
    writer = new StageWriter(h.svc);
    A = await h.tenant("a");
    B = await h.tenant("b");
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
  }, 120_000);

  const docsIn = (batchId: string) =>
    h.count(`SELECT count(*)::int AS n FROM "LegacySalesDocument" WHERE "batchId" = $1`, batchId);
  const linesIn = (batchId: string) =>
    h.count(
      `SELECT count(*)::int AS n FROM "LegacySalesLine" l JOIN "LegacySalesDocument" d ON d."id" = l."documentId" WHERE d."batchId" = $1`,
      batchId,
    );
  const issueCount = (batchId: string) =>
    h.count(`SELECT count(*)::int AS n FROM "LegacyImportIssue" WHERE "batchId" = $1`, batchId);
  const issuesOf = (batchId: string, code: string) =>
    h.prisma.legacyImportIssue.findMany({
      where: { batchId, code },
      orderBy: { createdAt: "asc" },
    });

  async function stage(tenantId: string, batchId: string, rows: string[][], cutoff?: string) {
    const fileId = await h.seedFile(tenantId, batchId);
    const read = await readRows(rows);
    const outcome = await h.as(tenantId, () =>
      writer.stageFile(stageInput({ tenantId, batchId, fileId }, read, cutoff ?? null)),
    );
    return { fileId, read, outcome };
  }

  const twoDocs = () => [
    acmeRow("1001", "Acme Foods", "1/5/2025", "Widget", "2", "5.00", "10.00"),
    acmeRow("1001", "Acme Foods", "1/5/2025", "Gadget", "1", "7.50", "7.50"),
    acmeRow("1002", "Acme Foods", "1/6/2025", "Widget", "3", "5.00", "15.00"),
  ];

  it("stores a clean file: documents, lines as given, linesTotal from the file's own totals", async () => {
    const batch = await h.seedBatch(A);
    const { outcome } = await stage(A, batch, twoDocs());
    expect(outcome).toMatchObject({ stored: 2, lines: 3, duplicates: 0, held: 0 });
    const d = await h.prisma.legacySalesDocument.findFirstOrThrow({
      where: { batchId: batch, sourceNumber: "1001" },
      include: { lines: { orderBy: { lineNo: "asc" } } },
    });
    expect(d.sourceKey).toBe("untyped+:1001");
    expect(d.customerId).toBeNull();
    expect(Number(d.linesTotal)).toBe(17.5);
    expect(d.lines.map((l) => [Number(l.qty), Number(l.unitPrice), Number(l.total)])).toEqual([
      [2, 5, 10],
      [1, 7.5, 7.5],
    ]);
    expect(d.lines.every((l) => l.unitKnown === false && l.productId === null)).toBe(true);
  });

  it("T16 same file again in a second batch: 0 new rows, a duplicate issue per document", async () => {
    const b1 = await h.seedBatch(A);
    await stage(A, b1, twoDocs());
    const b2 = await h.seedBatch(A);
    const { outcome } = await stage(A, b2, twoDocs());
    expect(await docsIn(b2)).toBe(0);
    expect(await linesIn(b2)).toBe(0);
    expect(outcome).toMatchObject({ stored: 0, duplicates: 2 });
    const dups = await issuesOf(b2, STAGE_ISSUE_CODES.DUPLICATE_DOCUMENT);
    expect(dups.map((i) => i.sourceDocKey).sort()).toEqual(["untyped+:1001", "untyped+:1002"]);
    expect(dups.every((i) => i.severity === "WARNING")).toBe(true);
  });

  it("T16 a changed document is held with a diff and the staged row is never changed", async () => {
    const b1 = await h.seedBatch(A);
    await stage(A, b1, [
      acmeRow("2001", "Acme Foods", "2/1/2025", "Widget", "2", "50.00", "100.00"),
    ]);
    const b2 = await h.seedBatch(A);
    const { outcome } = await stage(A, b2, [
      acmeRow("2001", "Acme Foods", "2/1/2025", "Widget", "2", "60.00", "120.00"),
    ]);
    expect(await docsIn(b2)).toBe(0);
    expect(outcome.held).toBe(1);
    const changed = await issuesOf(b2, STAGE_ISSUE_CODES.DOCUMENT_CHANGED);
    expect(changed).toHaveLength(1);
    expect(changed[0].severity).toBe("ERROR");
    expect(changed[0].sourceDocKey).toBe("untyped+:2001");
    expect(changed[0].message).toContain("total 100.00 -> 120.00");
    const staged = await h.prisma.legacySalesDocument.findFirstOrThrow({
      where: { batchId: b1, sourceNumber: "2001" },
    });
    expect(Number(staged.linesTotal)).toBe(100);
  });

  it("T16 two documents with one key and different content in one batch: both held, neither stored", async () => {
    // R-2573: the guarded delete keeps rows while another live batch holds a deferring issue, and the shared
    // business A carries one (the DOCUMENT_CHANGED case above), so this case runs in a business of its own
    const T = await h.tenant(`w${Math.random().toString(36).slice(2, 8)}`);
    const b = await h.seedBatch(T);
    await stage(T, b, [acmeRow("3001", "Acme Foods", "3/1/2025", "Widget", "1", "10.00", "10.00")]);
    expect(await docsIn(b)).toBe(1);
    const second = await stage(T, b, [
      acmeRow("3001", "Acme Foods", "3/1/2025", "Widget", "1", "11.00", "11.00"),
    ]);
    expect(await docsIn(b)).toBe(0);
    expect(second.outcome.held).toBe(1);
    const conflicts = await issuesOf(b, STAGE_ISSUE_CODES.DUPLICATE_KEY_CONFLICT);
    expect(conflicts).toHaveLength(2);
    expect(new Set(conflicts.map((i) => i.fileId)).size).toBe(2);
  });

  it("T16 the same document twice in one batch (two files, same content) is stored once", async () => {
    const b = await h.seedBatch(A);
    const row = [acmeRow("3101", "Acme Foods", "3/1/2025", "Widget", "1", "10.00", "10.00")];
    await stage(A, b, row);
    const again = await stage(A, b, row);
    expect(await docsIn(b)).toBe(1);
    expect(again.outcome.duplicates).toBe(1);
  });

  it("re-running a file (a stalled job) replaces its own rows: same row set, no duplicates, no stale issues", async () => {
    // R-2573: the guarded delete keeps rows while another live batch holds a deferring issue, and the shared
    // business A carries one (the DOCUMENT_CHANGED case above), so this case runs in a business of its own
    const T = await h.tenant(`w${Math.random().toString(36).slice(2, 8)}`);
    const b = await h.seedBatch(T);
    const fileId = await h.seedFile(T, b);
    const read = await readRows([
      ...twoDocs(),
      acmeRow("1003", "", "1/7/2025", "Widget", "1", "5.00", "5.00"),
    ]);
    const input = stageInput({ tenantId: T, batchId: b, fileId }, read);
    await h.as(T, () => writer.stageFile(input));
    const first = [await docsIn(b), await linesIn(b)];
    const issues1 = await issueCount(b);
    await h.as(T, () => writer.stageFile(input));
    expect([await docsIn(b), await linesIn(b)]).toEqual(first);
    expect(await issueCount(b)).toBe(issues1);
    expect(issues1).toBeGreaterThan(0); // the blank-customer document is held with a row error
  });

  it("T11 a document dated after the cutover is held with an issue row; the cutover day itself is kept", async () => {
    const b = await h.seedBatch(A, { cutoverDate: "2025-06-30" });
    const { outcome } = await stage(
      A,
      b,
      [
        acmeRow("4001", "Acme Foods", "6/30/2025", "Widget", "1", "10.00", "10.00"),
        acmeRow("4002", "Acme Foods", "7/1/2025", "Widget", "1", "10.00", "10.00"),
      ],
      "2025-06-30",
    );
    expect(outcome).toMatchObject({ stored: 1, held: 1 });
    const stored = await h.prisma.legacySalesDocument.findMany({ where: { batchId: b } });
    expect(stored.map((d) => d.sourceNumber)).toEqual(["4001"]);
    const issues = await issuesOf(b, STAGE_ISSUE_CODES.AFTER_CUTOVER);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ severity: "ERROR", sourceDocKey: "untyped+:4002" });
  });

  it("guard 2: a held document and a document with keyFinal === false are never stored", async () => {
    const b = await h.seedBatch(A);
    const fileId = await h.seedFile(A, b);
    // a short row is dropped by the parser: its document is held and its key is provisional
    const read = await readRows([
      acmeRow("5001", "Acme Foods", "5/1/2025", "Widget", "1", "10.00", "10.00"),
      acmeRow("5002", "Acme Foods", "5/1/2025", "Widget", "1", "10.00", "10.00"),
      acmeRow("5002", "Acme Foods", "5/1/2025", "Gadget", "1", "10.00", "10.00").slice(0, 8),
    ]);
    const provisional = read.documents.find((d) => d.docNumber === "5002") as StageDocument;
    expect(provisional.keyFinal).toBe(false);
    // and a forced one: not held, but still provisional. It must not be stored either.
    const forced: StageDocument = {
      ...(read.documents.find((d) => d.docNumber === "5001") as StageDocument),
      docNumber: "5003",
      sourceKey: "untyped+:5003",
      keyFinal: false,
      held: false,
      holdCodes: [],
    };
    await h.as(A, () =>
      writer.stageFile({
        tenantId: A,
        batchId: b,
        fileId,
        cutoverDate: null,
        documents: [...read.documents, forced],
        issues: read.issues,
      }),
    );
    const keys = (await h.prisma.legacySalesDocument.findMany({ where: { batchId: b } })).map(
      (d) => d.sourceKey,
    );
    expect(keys).toEqual(["untyped+:5001"]);
  });

  it("T51 a linked re-load of staged documents matches them: 0 new rows, ids filled, a total mismatch held", async () => {
    const fileBatch = await h.seedBatch(A);
    await stage(A, fileBatch, [
      acmeRow("6001", "Acme Foods", "8/1/2025", "Widget", "1", "10.00", "10.00"),
      acmeRow("6002", "Acme Foods", "8/2/2025", "Widget", "1", "20.00", "20.00"),
      acmeRow("6003", "Acme Foods", "8/3/2025", "Widget", "1", "30.00", "30.00"),
    ]);
    const tenantDocs = () =>
      h.count(`SELECT count(*)::int AS n FROM "LegacySalesDocument" WHERE "tenantId" = $1`, A);
    const before = await tenantDocs();
    const linkedBatch = fileBatch; // SA-1346 M2: linking happens inside one import
    const fileId = await h.seedFile(A, linkedBatch);
    const read = await readRows([
      acmeRow("6001", "Acme Foods", "8/1/2025", "Widget", "1", "10.00", "10.00"),
      acmeRow("6002", "Acme Foods", "8/2/2025", "Widget", "1", "20.00", "20.00"),
      acmeRow("6003", "Acme Foods", "8/3/2025", "Widget", "1", "31.00", "31.00"), // seeded mismatch
    ]);
    const txn: Record<string, string> = { "6001": "TX-1", "6002": "TX-2", "6003": "TX-3" };
    const documents: StageDocument[] = read.documents.map((d) => ({
      ...d,
      sourceTxn: { space: "qbd" as const, id: txn[d.docNumber] },
    }));
    const outcome = await h.as(A, () =>
      writer.stageFile({
        tenantId: A,
        batchId: linkedBatch,
        fileId,
        cutoverDate: null,
        documents,
        issues: [],
      }),
    );
    expect(await tenantDocs()).toBe(before);
    expect(outcome).toMatchObject({ stored: 0, matched: 2 });
    const rows = await h.prisma.legacySalesDocument.findMany({
      where: { batchId: fileBatch, sourceNumber: { in: ["6001", "6002", "6003"] } },
      orderBy: { sourceNumber: "asc" },
    });
    expect(rows.map((r) => [r.sourceNumber, r.sourceTxnSpace, r.sourceTxnId])).toEqual([
      ["6001", "qbd", "TX-1"],
      ["6002", "qbd", "TX-2"],
      ["6003", null, null], // the mismatch is held, never filled and never overwritten
    ]);
    expect(Number(rows[2].linesTotal)).toBe(30);
    const held = await issuesOf(linkedBatch, STAGE_ISSUE_CODES.LINKED_MATCH_CONFLICT);
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({ severity: "ERROR", sourceDocKey: "untyped+:6003" });
  });

  it("T51 a document whose ids were filled from the other id space is held, not refilled", async () => {
    const fileBatch = await h.seedBatch(A);
    await stage(A, fileBatch, [
      acmeRow("6101", "Acme Foods", "9/1/2025", "Widget", "1", "10.00", "10.00"),
    ]);
    const load = async (space: "qbd" | "qbo", id: string) => {
      const b = fileBatch; // SA-1346 M2: linking happens inside one import
      const fileId = await h.seedFile(A, b);
      const read = await readRows([
        acmeRow("6101", "Acme Foods", "9/1/2025", "Widget", "1", "10.00", "10.00"),
      ]);
      const documents = read.documents.map((d) => ({ ...d, sourceTxn: { space, id } }));
      await h.as(A, () =>
        writer.stageFile({
          tenantId: A,
          batchId: b,
          fileId,
          cutoverDate: null,
          documents,
          issues: [],
        }),
      );
      return b;
    };
    await load("qbd", "TX-9");
    const second = await load("qbo", "OL-9");
    const row = await h.prisma.legacySalesDocument.findFirstOrThrow({
      where: { batchId: fileBatch, sourceNumber: "6101" },
    });
    expect([row.sourceTxnSpace, row.sourceTxnId]).toEqual(["qbd", "TX-9"]);
    expect(await issuesOf(second, STAGE_ISSUE_CODES.LINKED_MATCH_CONFLICT)).toHaveLength(1);
  });

  it("many year files in one batch: per-file count, years and total, and the batch adds up", async () => {
    const b = await h.seedBatch(A);
    const years: [number, string[][]][] = [
      [
        2023,
        [
          acmeRow("7001", "Acme Foods", "3/1/2023", "Widget", "1", "0.10", "0.10"),
          acmeRow("7001", "Acme Foods", "3/1/2023", "Gadget", "1", "0.20", "0.20"),
          acmeRow("7002", "Acme Foods", "4/1/2023", "Widget", "2", "10.00", "20.00"),
          acmeRow("7003", "Acme Foods", "5/1/2023", "Widget", "1", "5.05", "5.05"),
        ],
      ],
      [2024, [acmeRow("7101", "Acme Foods", "2/1/2024", "Widget", "4", "10.00", "40.00")]],
      [
        2025,
        [
          acmeRow("7201", "Acme Foods", "1/1/2025", "Widget", "1", "1.00", "1.00"),
          acmeRow("7202", "Acme Foods", "2/1/2025", "Widget", "1", "2.00", "2.00"),
          acmeRow("7202", "Acme Foods", "2/1/2025", "Gadget", "1", "3.00", "3.00"),
        ],
      ],
    ];
    const ids: string[] = [];
    for (const [year, rows] of years) {
      // eslint-disable-next-line no-await-in-loop
      const fileId = await h.seedFile(A, b, { name: `acme-sales-${year}.csv` });
      ids.push(fileId);
      // eslint-disable-next-line no-await-in-loop
      const read = await readRows(rows);
      // eslint-disable-next-line no-await-in-loop
      await h.as(A, () => writer.stageFile(stageInput({ tenantId: A, batchId: b, fileId }, read)));
    }
    const summaries = await h.as(A, () => summarizeBatchFiles(h.svc, b));
    expect(summaries.map((s) => [s.fileId, s.years, s.documents, s.total])).toEqual([
      [ids[0], [2023], 3, 25.35],
      [ids[1], [2024], 1, 40],
      [ids[2], [2025], 2, 6],
    ]);
    expect(summaries.reduce((n, s) => n + s.documents, 0)).toBe(await docsIn(b));
  });

  it("R-402 m4: a document whose lines add past the Decimal(12,2) column is held with a coded issue, nothing is inserted, no raw database error", async () => {
    const b = await h.seedBatch(A);
    // each line is within the line limit (under 1e10); together they are about 2e10, past the column
    const rows = [
      acmeRow("9001", "Acme Foods", "1/5/2025", "Widget", "1", "5.00", "9999999999.99"),
      acmeRow("9001", "Acme Foods", "1/5/2025", "Gadget", "1", "5.00", "9999999999.99"),
      acmeRow("9002", "Acme Foods", "1/6/2025", "Widget", "1", "5.00", "10.00"),
    ];
    const { outcome } = await stage(A, b, rows);
    expect(outcome).toMatchObject({ stored: 1, held: 1 });
    expect(await docsIn(b)).toBe(1);
    const held = await issuesOf(b, STAGE_ISSUE_CODES.DOCUMENT_TOTAL_OUT_OF_RANGE);
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({
      severity: "ERROR",
      sourceDocKey: expect.stringContaining("9001"),
    });
  });

  describe.each([["STAGED"], ["CONFIRMED"]])(
    "SA-1346 M2: a linked file never edits a document of another import (that import is %s)",
    (otherStatus) => {
      it("batch 2's file carries transaction ids for a document staged in batch 1: batch 1's row is unchanged, batch 2 records one warning", async () => {
        const first = await h.seedBatch(A);
        const num = otherStatus === "STAGED" ? "8001" : "8002";
        // a credit document: the file branch stages it as NEGATIVE_UNKNOWN; a linked load could name its real kind
        await stage(A, first, [
          acmeRow(num, "Acme Foods", "10/1/2025", "Widget", "1", "-10.00", "-10.00"),
        ]);
        if (otherStatus === "CONFIRMED") {
          await h.as(A, () =>
            h.svc.tenantTransaction((tx: any) =>
              tx.legacyImportBatch.updateMany({
                where: { id: first },
                data: { status: "CONFIRMED", confirmedAt: new Date() },
              }),
            ),
          );
        }
        const rowOf = () =>
          h.prisma.legacySalesDocument.findFirstOrThrow({
            where: { batchId: first, sourceNumber: num },
          });
        const before = await rowOf();
        expect(before).toMatchObject({ kind: "NEGATIVE_UNKNOWN", sourceTxnId: null });

        const second = await h.seedBatch(A);
        const fileId = await h.seedFile(A, second);
        const read = await readRows([
          acmeRow(num, "Acme Foods", "10/1/2025", "Widget", "1", "-10.00", "-10.00"),
        ]);
        const documents: StageDocument[] = read.documents.map((d) => ({
          ...d,
          typedKind: "CREDIT_MEMO" as const,
          sourceTxn: { space: "qbd" as const, id: "TX-80" },
        }));
        await h.as(A, () =>
          writer.stageFile({
            tenantId: A,
            batchId: second,
            fileId,
            cutoverDate: null,
            documents,
            issues: [],
          }),
        );

        const after = await rowOf();
        expect(after).toEqual(before); // sourceTxnSpace, sourceTxnId, kind: nothing moved
        expect(await docsIn(second)).toBe(0);
        const warned = await issuesOf(second, STAGE_ISSUE_CODES.LINKED_MATCH_IN_OTHER_BATCH);
        expect(warned).toHaveLength(1);
        expect(warned[0]).toMatchObject({ severity: "WARNING" });
        expect(warned[0]!.message).toBe(
          "This file's transaction ids belong to a document in another import; upload both files in one import to link them.",
        );
        expect(await issueCount(second)).toBe(1);
      });
    },
  );

  it("SA-1346 M2: the same file pair inside one import links, and a credit document takes its real kind", async () => {
    const b = await h.seedBatch(A);
    await stage(A, b, [
      acmeRow("8101", "Acme Foods", "10/2/2025", "Widget", "1", "-5.00", "-5.00"),
    ]);
    const fileId = await h.seedFile(A, b);
    const read = await readRows([
      acmeRow("8101", "Acme Foods", "10/2/2025", "Widget", "1", "-5.00", "-5.00"),
    ]);
    const documents: StageDocument[] = read.documents.map((d) => ({
      ...d,
      typedKind: "CREDIT_MEMO" as const,
      sourceTxn: { space: "qbd" as const, id: "TX-81" },
    }));
    const outcome = await h.as(A, () =>
      writer.stageFile({
        tenantId: A,
        batchId: b,
        fileId,
        cutoverDate: null,
        documents,
        issues: [],
      }),
    );
    expect(outcome).toMatchObject({ stored: 0, matched: 1 });
    const row = await h.prisma.legacySalesDocument.findFirstOrThrow({
      where: { batchId: b, sourceNumber: "8101" },
    });
    expect([row.kind, row.sourceTxnSpace, row.sourceTxnId]).toEqual([
      "CREDIT_MEMO",
      "qbd",
      "TX-81",
    ]);
  });

  it("T18 (DB half): a writer for tenant A's batch run in tenant B's context is refused before any write", async () => {
    const batch = await h.seedBatch(A);
    const fileId = await h.seedFile(A, batch);
    const read = await readRows(twoDocs());
    const run = h.as(B, () =>
      writer.stageFile(stageInput({ tenantId: A, batchId: batch, fileId }, read)),
    );
    await expect(run).rejects.toMatchObject({
      response: expect.objectContaining({ code: API_ERROR_CODES.LEGACY_IMPORT_JOB_REFUSED }),
    });
    expect(await docsIn(batch)).toBe(0);
    expect(await issueCount(batch)).toBe(0);
  });
});
