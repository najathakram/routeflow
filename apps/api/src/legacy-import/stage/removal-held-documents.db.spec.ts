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
    const upload = (T: string, source?: "CSV", customer = "Acme Foods") =>
      h.as(T, () =>
        opening.upload(
          "acme-user",
          { cutoverDate: "2026-11-30", source },
          { bytes: csv([[customer, ...OPEN_1001.slice(1)]]), fileName: "acme-open-items.csv" },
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

    // PR-9: the same customer merges into one row (stage-cross-batch.db.spec.ts); a different customer is skipped.
    it("F1a: history holds 1001, an opening upload of another customer skipped it (OPEN_ITEM_KEY_TAKEN): removing history is refused, 1001 stays", async () => {
      const T = await h.tenant("a");
      const H = await history(T, row("1001"));
      const O = (await upload(T, undefined, "Acme Bakery")).batchId;
      expect(await issueCodes(O)).toContain("OPEN_ITEM_KEY_TAKEN");
      await removeIsRefused(T, H, O);
      expect(await rowsOf(T, "untyped+:1001")).toBe(1);
    });

    it("F1b: the opening batch holds 1001, history of another customer skipped it (OPENING_ITEM_MATCH, same source): removing the opening batch is refused", async () => {
      const T = await h.tenant("b");
      const O = (await upload(T)).batchId;
      const H = await history(T, [
        acmeRow("1001", "Acme Bakery", "1/5/2025", "Widget", "2", "5.00", "10.00"),
      ]);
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

    it("R-2581 B1: a linked chunk that meets another batch only by transaction id (LINKED_MATCH_CONFLICT) waits for the removal's lock: TXN-19 keeps its row", async () => {
      const T = await h.tenant("n");
      const A = await history(T, row("1901"), { space: "qbd", id: "TXN-19" });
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
      const staging = history(T, row("1902"), { space: "qbd", id: "TXN-19" });
      try {
        await waitForBlockedSession(h.prisma as any);
      } finally {
        release();
        await remover;
      }
      await staging;
      expect(
        await h.prisma.legacySalesDocument.count({ where: { tenantId: T, sourceTxnId: "TXN-19" } }),
      ).toBe(1);
    });

    it("R-2581 B5: a stalled re-run and a removal never deadlock (lock first, then the batch row)", async () => {
      const T = await h.tenant("o");
      const A = await history(T, row("2901"));
      await h.as(T, () =>
        h.svc.tenantTransaction((tx: any) =>
          tx.legacyImportBatch.updateMany({
            where: { id: A },
            data: { status: "PARSING", updatedAt: new Date() },
          }),
        ),
      );
      const fileId = (await h.prisma.legacyImportFile.findFirstOrThrow({ where: { batchId: A } }))
        .id;
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      let locked!: () => void;
      const gotLock = new Promise<void>((r) => (locked = r));
      const remover = h.as(T, () =>
        h.svc.tenantTransaction(async (tx: any) => {
          await advisoryXactLock(tx, "legacy-import-file", `opening-items:${T}`);
          locked();
          await held;
          await tx.legacyImportBatch.updateMany({
            where: { id: A },
            data: { updatedAt: new Date() },
          });
        }),
      );
      await gotLock;
      const rerun = h.as(T, () =>
        writer.stageFile({
          ...stageInput({ tenantId: T, batchId: A, fileId }, { documents: [], issues: [] }),
          heartbeat: true,
        }),
      );
      await new Promise((r) => setTimeout(r, 1000));
      release();
      const done = await Promise.allSettled([rerun, remover]);
      expect(done.map((d) => d.status)).toEqual(["fulfilled", "fulfilled"]);
    });

    it("R-2581 B4: the 409 names the other import to remove first, or keep both; when no order works it says so plainly", async () => {
      const T = await h.tenant("p");
      const A = await history(T, row("3901"));
      const C = await history(T, row("3901")); // C skipped 3901 against A
      const refusal = async (id: string) =>
        h.as(T, () => svc.remove(id)).catch((e: any) => e.response);
      const one = await refusal(A);
      expect(one.batchId).toBe(C);
      expect(one.message).toMatch(
        /^Another import is waiting on this one\. Remove acme-sales\.csv, uploaded \d{4}-\d{2}-\d{2} first, or keep both\.$/,
      );
      expect(one.message).not.toMatch(/holds/);
      const D = await history(T, row("3902"));
      await history(T, row("3902")); // E skipped 3902 against D
      const none = await refusal(D);
      expect(none.batchId).toBeNull();
      expect(none.message).toBe(
        "No import in this business can be removed right now; this is being fixed (support reference W-1845).",
      );
    });

    it("R-2585 N1: an empty UPLOADED batch and an empty FAILED batch are removed while a re-export with skips is live (as on master)", async () => {
      const T = await h.tenant("q");
      await history(T, row("4901"));
      await history(T, row("4901")); // a re-export: DUPLICATE_DOCUMENT, so the business has a defer issue
      const empty = await h.seedBatch(T, { status: "UPLOADED" });
      const failed = await h.seedBatch(T, { status: "FAILED" });
      await expect(h.as(T, () => svc.remove(empty))).resolves.toMatchObject({
        status: "DISCARDED",
      });
      await expect(h.as(T, () => svc.remove(failed))).resolves.toMatchObject({
        status: "DISCARDED",
      });
    });

    /** Holds the business lock for `ms` (or until released), the way a long removal or post does. */
    async function holdLock(T: string) {
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      let locked!: () => void;
      const gotLock = new Promise<void>((r) => (locked = r));
      const tx = h.as(T, () =>
        h.svc.tenantTransaction(
          async (db: any) => {
            await advisoryXactLock(db, "legacy-import-file", `opening-items:${T}`);
            locked();
            await held;
          },
          { timeout: 120_000 } as any,
        ),
      );
      await gotLock;
      return { release, done: tx };
    }

    it("R-2585 lock wait: a chunk redone under the lock waits out a holder that lets go after 6 s (one retry), and stores", async () => {
      const T = await h.tenant("r");
      await history(T, row("5901"), { space: "qbd", id: "TXN-59" });
      const holder = await holdLock(T);
      const timer = setTimeout(() => holder.release(), 6000);
      try {
        // same transaction id, other key: LINKED_MATCH_CONFLICT, so the chunk needs the lock
        const C = await history(T, row("5902"), { space: "qbd", id: "TXN-59" });
        expect(await issueCodes(C)).toContain("LINKED_MATCH_CONFLICT");
      } finally {
        clearTimeout(timer);
        holder.release();
        await holder.done;
      }
    }, 60_000);

    it("R-2585 lock wait: a holder that never lets go ends the stage with the 55P03 error visible, after the retries", async () => {
      const T = await h.tenant("s");
      await history(T, row("5911"), { space: "qbd", id: "TXN-60" });
      const holder = await holdLock(T);
      try {
        await expect(history(T, row("5912"), { space: "qbd", id: "TXN-60" })).rejects.toThrow(
          /55P03|lock timeout/i,
        );
      } finally {
        holder.release();
        await holder.done;
      }
    }, 90_000);

    it("R-2585 wording: the skipped documents are listed once each in the 409 payload", async () => {
      const T = await h.tenant("t");
      const A = await history(T, row("3951"));
      await history(T, row("3951"));
      await history(T, row("3951")); // two re-exports skipped the same document
      const refusal = await h.as(T, () => svc.remove(A)).catch((e: any) => e.response);
      expect(refusal.documents).toEqual(["3951"]);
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
