/**
 * R-2566 F1 / R-2567, real Postgres: removing a batch never loses a document that another LIVE batch skipped because this
 * batch held it. One case per defer code (`skip-codes.ts`), each in the direction that wrote it, and the race between a
 * removal and a stage. Behaviour is the existing DUPLICATE_DOCUMENT path's: the removal is REFUSED (coded 409 naming the
 * dependent batch). Synthetic `acme` data on throwaway `qa-a3-*` tenants.
 */
import { advisoryXactLock } from "../../common/db-locks";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import { describeDb, waitForBlockedSession } from "../../common/testing/db-spec";
import { makeStageHarness, type StageHarness } from "../testing/stage-db-harness";
import { acmeRow, readRows, stageInput } from "../testing/stage-fixtures";
import { csvCell } from "../testing/synthetic-sales-file";
import { OpeningItemsService } from "../opening-balance/opening-items.service";
import { LegacyBatchService } from "./legacy-batch.service";
import { StageRunner } from "./stage-runner";
import { StageWriter } from "./stage-writer";

const HEADERS = ["Customer", "Number", "Date", "Due Date", "Open Balance", "Original Amount"];
const csv = (rows: string[][]) =>
  Buffer.from([HEADERS, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n");
const OPEN_1001 = ["Acme Foods", "1001", "9/15/2026", "10/15/2026", "75.00", "100.00"];

describeDb(
  "R-2566 F1: a removal never loses a document another live batch skipped (real Postgres)",
  () => {
    let h: StageHarness;
    let writer: StageWriter;
    let svc: LegacyBatchService;
    let opening: OpeningItemsService;
    const env = process.env.LEGACY_IMPORT_ENABLED;

    beforeAll(async () => {
      process.env.LEGACY_IMPORT_ENABLED = "true";
      h = await makeStageHarness("rh");
      writer = new StageWriter(h.svc);
      svc = new LegacyBatchService(h.svc, {} as any, {} as any);
      opening = new OpeningItemsService(h.svc, { getEffectiveMode: async () => "on" } as any);
    }, 120_000);
    afterAll(async () => {
      process.env.LEGACY_IMPORT_ENABLED = env;
      await h?.dispose();
    }, 120_000);

    const row = (invoice: string, price = "5.00", total = "10.00") => [
      acmeRow(invoice, "Acme Foods", "1/5/2025", "Widget", "2", price, total),
    ];

    /** A STAGED history batch written by the real writer. `link` gives each document a linked transaction id. */
    async function history(
      T: string,
      rows: string[][],
      link?: { space: "qbd" | "qbo"; id: string },
    ): Promise<string> {
      const batchId = await h.seedBatch(T, { status: "PARSING" });
      const fileId = await h.seedFile(T, batchId);
      const read = await readRows(rows);
      const documents = link
        ? read.documents.map((d) => ({ ...d, sourceTxn: link }))
        : read.documents;
      await h.as(T, () =>
        writer.stageFile(stageInput({ tenantId: T, batchId, fileId }, { ...read, documents })),
      );
      await h.as(T, () =>
        h.svc.tenantTransaction((tx: any) =>
          tx.legacyImportBatch.updateMany({ where: { id: batchId }, data: { status: "STAGED" } }),
        ),
      );
      return batchId;
    }
    const upload = (T: string, source?: "CSV") =>
      h.as(T, () =>
        opening.upload(
          "acme-user",
          { cutoverDate: "2026-11-30", source },
          { bytes: csv([OPEN_1001]), fileName: "acme-open-items.csv" },
        ),
      );
    const issueCodes = async (batchId: string) =>
      (await h.prisma.legacyImportIssue.findMany({ where: { batchId } })).map((i) => i.code);
    const rowsOf = (T: string, key: string) =>
      h.prisma.legacySalesDocument.count({ where: { tenantId: T, sourceKey: key } });

    async function removeIsRefused(T: string, holder: string, dependent: string) {
      await expect(h.as(T, () => svc.remove(holder))).rejects.toMatchObject({
        response: expect.objectContaining({
          code: API_ERROR_CODES.LEGACY_IMPORT_DOCUMENT_IN_OTHER_BATCH,
          batchId: dependent,
        }),
      });
    }

    it("F1a: history holds 1001, an opening upload skipped it (OPEN_ITEM_KEY_TAKEN): removing history is refused, 1001 stays", async () => {
      const T = await h.tenant("a");
      const H = await history(T, row("1001"));
      const O = (await upload(T)).batchId;
      expect(await issueCodes(O)).toContain("OPEN_ITEM_KEY_TAKEN");
      await removeIsRefused(T, H, O);
      expect(await rowsOf(T, "untyped+:1001")).toBe(1);
    });

    it("F1b: the opening batch holds 1001, history skipped it (OPENING_ITEM_MATCH, same source): removing the opening batch is refused", async () => {
      const T = await h.tenant("b");
      const O = (await upload(T)).batchId;
      const H = await history(T, row("1001"));
      expect(await issueCodes(H)).toContain("OPENING_ITEM_MATCH");
      await removeIsRefused(T, O, H);
      expect(await rowsOf(T, "untyped+:1001")).toBe(1);
    });

    it("F1c: another source's opening batch holds 1001, history skipped it by number and customer (OPENING_ITEM_MATCH): refused", async () => {
      const T = await h.tenant("c");
      const O = (await upload(T, "CSV")).batchId;
      const H = await history(T, row("1001"));
      expect(await issueCodes(H)).toContain("OPENING_ITEM_MATCH");
      await removeIsRefused(T, O, H);
      expect(await h.prisma.legacySalesDocument.count({ where: { tenantId: T, batchId: O } })).toBe(
        1,
      );
    });

    it("R-2567 P1: A holds K, C re-exports K with other content (DOCUMENT_CHANGED): removing A is refused, K stays", async () => {
      const T = await h.tenant("d");
      const A = await history(T, row("2001"));
      const C = await history(T, row("2001", "6.00", "12.00"));
      expect(await issueCodes(C)).toContain("DOCUMENT_CHANGED");
      await removeIsRefused(T, A, C);
      expect(await rowsOf(T, "untyped+:2001")).toBe(1);
    });

    it("LINKED_MATCH_IN_OTHER_BATCH: a linked file matched a document held by A: removing A is refused, K stays", async () => {
      const T = await h.tenant("e");
      const A = await history(T, row("3001"));
      const C = await history(T, row("3001"), { space: "qbd", id: "TXN-1" });
      expect(await issueCodes(C)).toContain("LINKED_MATCH_IN_OTHER_BATCH");
      await removeIsRefused(T, A, C);
      expect(await rowsOf(T, "untyped+:3001")).toBe(1);
    });

    it("P2b: an opening item skipped because a history document carries its transaction id (OPEN_ITEM_KEY_TAKEN by txn id): removing history is refused", async () => {
      const T = await h.tenant("h");
      const H = await history(T, row("1001"), { space: "qbd", id: "TXN-9" });
      const O = (
        await h.as(T, () =>
          opening.upload(
            "acme-user",
            { cutoverDate: "2026-11-30" },
            {
              bytes: Buffer.from(
                "Customer,Number,Date,Due Date,Open Balance,Transaction ID\n" +
                  "Acme Foods,INV-1001,9/15/2026,10/15/2026,75.00,TXN-9\n",
              ),
              fileName: "acme-open-items.csv",
            },
          ),
        )
      ).batchId;
      expect(await issueCodes(O)).toContain("OPEN_ITEM_KEY_TAKEN");
      await removeIsRefused(T, H, O);
      expect(await rowsOf(T, "untyped+:1001")).toBe(1);
    });

    it("P2c: a history document skipped because its transaction id is already staged under another key (LINKED_MATCH_CONFLICT): removing the holder is refused", async () => {
      const T = await h.tenant("i");
      const A = await history(T, row("6001"), { space: "qbd", id: "TXN-6" });
      const C = await history(T, row("6002"), { space: "qbd", id: "TXN-6" });
      expect(await issueCodes(C)).toContain("LINKED_MATCH_CONFLICT");
      await removeIsRefused(T, A, C);
      expect(await rowsOf(T, "untyped+:6001")).toBe(1);
    });

    it("failFile: a failed file keeps the rows another live batch skipped for, and still reports the failure", async () => {
      const T = await h.tenant("j");
      const A = await history(T, row("7001"));
      await history(T, row("7001")); // C: DUPLICATE_DOCUMENT against A
      const fileId = (await h.prisma.legacyImportFile.findFirstOrThrow({ where: { batchId: A } }))
        .id;
      const outcome: { failed?: boolean } = await h.as(T, () =>
        (writer as any).failFile({ tenantId: T, batchId: A, fileId }, undefined),
      );
      expect(outcome.failed).toBe(true);
      expect(await rowsOf(T, "untyped+:7001")).toBe(1);
      expect(await issueCodes(A)).toContain("DOCUMENT_STAGED_CONCURRENTLY");
    });

    it("finish(FAILED): a failed batch keeps the rows another live batch skipped for, and still reads FAILED", async () => {
      const T = await h.tenant("k");
      const A = await history(T, row("8001"));
      await history(T, row("8001")); // C: DUPLICATE_DOCUMENT against A
      await h.as(T, () =>
        h.svc.tenantTransaction((tx: any) =>
          tx.legacyImportBatch.updateMany({ where: { id: A }, data: { status: "PARSING" } }),
        ),
      );
      await h.as(T, () =>
        (new StageRunner(h.svc, {} as any, writer) as any).finish(A, "FAILED", {}),
      );
      expect(
        (await h.prisma.legacyImportBatch.findUniqueOrThrow({ where: { id: A } })).status,
      ).toBe("FAILED");
      expect(await rowsOf(T, "untyped+:8001")).toBe(1);
    });

    it("stageFile re-run: clearing the file's earlier rows keeps those another live batch skipped for", async () => {
      const T = await h.tenant("l");
      const A = await history(T, row("9001"));
      await history(T, row("9001")); // C: DUPLICATE_DOCUMENT against A
      const fileId = (await h.prisma.legacyImportFile.findFirstOrThrow({ where: { batchId: A } }))
        .id;
      await h.as(T, () =>
        writer.stageFile(
          stageInput({ tenantId: T, batchId: A, fileId }, { documents: [], issues: [] }),
        ),
      );
      expect(await rowsOf(T, "untyped+:9001")).toBe(1);
    });

    it("same-batch DUPLICATE_KEY_CONFLICT: the staged copy another live batch skipped for is kept", async () => {
      const T = await h.tenant("m");
      const A = await history(T, row("9101"));
      await history(T, row("9101")); // C: DUPLICATE_DOCUMENT against A
      const fileId = (await h.prisma.legacyImportFile.findFirstOrThrow({ where: { batchId: A } }))
        .id;
      // A's second file carries 9101 with other content: the conflict deletes the staged copy unless a batch depends on it
      const file2 = await h.seedFile(T, A);
      const read2 = await readRows(row("9101", "6.00", "12.00"));
      await h.as(T, () =>
        writer.stageFile(stageInput({ tenantId: T, batchId: A, fileId: file2 }, read2)),
      );
      void fileId;
      expect(await rowsOf(T, "untyped+:9101")).toBe(1);
    });

    it("a removal of a batch no one skipped for still goes through (the allow-list does not over-refuse)", async () => {
      const T = await h.tenant("f");
      const A = await history(T, row("4001"));
      await history(T, row("4002"));
      await expect(h.as(T, () => svc.remove(A))).resolves.toMatchObject({ status: "DISCARDED" });
    });

    it("R-2567 B2: a stage of a duplicate K waits for the removal's lock, then stores K itself: K exists exactly once", async () => {
      const T = await h.tenant("g");
      const A = await history(T, row("5001"));
      // the removal's critical section: it holds the business lock, deletes A's copy and ends A (what `remove` does)
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      let locked!: () => void;
      const gotLock = new Promise<void>((r) => (locked = r));
      const remover = h.as(T, () =>
        h.svc.tenantTransaction(async (tx: any) => {
          await advisoryXactLock(tx, "legacy-import-file", `opening-items:${T}`);
          locked();
          await held;
          await tx.legacySalesDocument.deleteMany({ where: { batchId: A } });
          await tx.legacyImportBatch.updateMany({
            where: { id: A },
            data: { status: "DISCARDED" },
          });
        }),
      );
      await gotLock;
      const staging = history(T, row("5001"));
      await waitForBlockedSession(h.prisma as any);
      release();
      await remover;
      const C = await staging;
      expect(await rowsOf(T, "untyped+:5001")).toBe(1);
      expect(await h.prisma.legacySalesDocument.count({ where: { batchId: C } })).toBe(1);
      expect(await issueCodes(C)).not.toContain("DUPLICATE_DOCUMENT");
    });
  },
);
