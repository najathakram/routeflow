/**
 * SA-1346 (R-402 B1 and M1), real Postgres.
 *
 *  - B1: a batch that ends FAILED owns no document (the runner deletes them in the same transaction as the status flip),
 *    so a retry stores every document and confirms whole. The invariant is pinned: no document belongs to a FAILED or
 *    DISCARDED batch.
 *  - M1: two batches parsing overlapping documents at the same moment: the chunk is retried once, the loser records coded
 *    DUPLICATE_DOCUMENT issues; a second unique-key error fails that file with DOCUMENT_STAGED_CONCURRENTLY, never
 *    "UNEXPECTED".
 *
 * Synthetic `acme` data; throwaway `qa-a3-*` tenants.
 */
import { Readable } from "stream";
import { describeDb } from "../../common/testing/db-spec";
import { makeStageHarness, type StageHarness } from "../testing/stage-db-harness";
import { acmeRow, readRows, stageInput } from "../testing/stage-fixtures";
import { salesCsv } from "../testing/synthetic-sales-file";
import { LegacyBatchService } from "./legacy-batch.service";
import { hashJobToken } from "./stage-job";
import { StageRunner } from "./stage-runner";
import { StageWriter } from "./stage-writer";
import { OpeningItemsService } from "../opening-balance/opening-items.service";

/** IF-3a: a MigrationSource other than the history stage's own QUICKBOOKS. */
const OTHER_SOURCE = "CSV";

describeDb("R-402 B1 / M1: documents shared between batches (real Postgres)", () => {
  let h: StageHarness;
  let writer: StageWriter;
  let batches: LegacyBatchService;

  beforeAll(async () => {
    h = await makeStageHarness("xb");
    writer = new StageWriter(h.svc);
    batches = new LegacyBatchService(h.svc, { delete: async () => undefined } as any, {} as any);
  }, 120_000);
  afterAll(() => h?.dispose(), 120_000);

  const rowsFor = (...numbers: string[]) =>
    numbers.map((n) => acmeRow(n, "Acme Foods", "1/5/2025", "Widget", "1", "5.00", "5.00"));
  const docsIn = (batchId: string) =>
    h.count(`SELECT count(*)::int AS n FROM "LegacySalesDocument" WHERE "batchId" = $1`, batchId);
  const issuesIn = (batchId: string) =>
    h.count(`SELECT count(*)::int AS n FROM "LegacyImportIssue" WHERE "batchId" = $1`, batchId);
  /** The real runner over a stored file; `writer` can be wrapped to make the job die after it stored its documents. */
  const runnerFor = (files: Record<string, Buffer>, w: Pick<StageWriter, "stageFile"> = writer) =>
    new StageRunner(
      h.svc,
      { downloadStream: async (key: string) => Readable.from([files[key]!]) } as any,
      w as StageWriter,
    );
  const parsingBatch = async (T: string, token: string, storageKey: string) => {
    const batchId = await h.seedBatch(T, { status: "PARSING", token: hashJobToken(token) });
    await h.seedFile(T, batchId, { storageKey });
    return batchId;
  };
  /** SA-1346 invariant: no document belongs to a FAILED or DISCARDED batch. */
  const documentsOfDeadBatches = (T: string) =>
    h.count(
      `SELECT count(*)::int AS n FROM "LegacySalesDocument" d JOIN "LegacyImportBatch" b ON b."id" = d."batchId" WHERE d."tenantId" = $1 AND b."status" IN ('FAILED', 'DISCARDED')`,
      T,
    );

  it("B1: a retry after a FAILED batch stages every document and confirms whole; a FAILED batch owns no document", async () => {
    const T = await h.tenant("b1");
    const files = {
      first: salesCsv(rowsFor("5001", "5002")),
      retry: salesCsv(rowsFor("5001", "5002", "5003")),
    };

    // The first run stores its two documents, then the job dies: the batch is FAILED (UNEXPECTED).
    const first = await parsingBatch(T, "tok-1", "first");
    const dying = {
      stageFile: async (input: any) => {
        await writer.stageFile(input);
        throw new Error("boom");
      },
    };
    await expect(
      h.as(T, () =>
        runnerFor(files, dying).run({
          tenantId: T,
          batchId: first,
          token: "tok-1",
          dateOrder: "MDY",
        }),
      ),
    ).rejects.toThrow("boom");
    expect(
      (await h.prisma.legacyImportBatch.findFirstOrThrow({ where: { id: first } })).status,
    ).toBe("FAILED");
    expect(await docsIn(first)).toBe(0);
    expect(await documentsOfDeadBatches(T)).toBe(0);
    expect(await issuesIn(first)).toBe(0); // (the file's own issue rows stay readable; this run had none)

    // The retry: a new batch with the same file, run to the end by the real job.
    const retry = await parsingBatch(T, "tok-2", "retry");
    await h.as(T, () =>
      runnerFor(files).run({ tenantId: T, batchId: retry, token: "tok-2", dateOrder: "MDY" }),
    );
    expect(await docsIn(retry)).toBe(3);
    const confirmed = await h.as(T, () => batches.confirm(retry));
    expect(confirmed).toMatchObject({ status: "CONFIRMED" });
    expect(await documentsOfDeadBatches(T)).toBe(0);
  });

  it("B1 pin: a batch that FAILS because every file was refused, and a DISCARDED batch, own no documents", async () => {
    const T = await h.tenant("b1pin");
    const bad = await parsingBatch(T, "tok-3", "bad");
    await h.as(T, () =>
      runnerFor({ bad: Buffer.from("not,a,known,layout\r\n1,2,3,4\r\n") }).run({
        tenantId: T,
        batchId: bad,
        token: "tok-3",
        dateOrder: "MDY",
      }),
    );
    const good = await parsingBatch(T, "tok-4", "good");
    await h.as(T, () =>
      runnerFor({ good: salesCsv(rowsFor("5101")) }).run({
        tenantId: T,
        batchId: good,
        token: "tok-4",
        dateOrder: "MDY",
      }),
    );
    await h.as(T, () => batches.remove(good));
    expect((await h.prisma.legacyImportBatch.findFirstOrThrow({ where: { id: bad } })).status).toBe(
      "FAILED",
    );
    expect(await documentsOfDeadBatches(T)).toBe(0);
  });

  it("M1: two batches parsing the same documents at once never end in a raw unique-key error", async () => {
    const T = await h.tenant("m1");
    const read = await readRows(rowsFor("6001", "6002"));
    const a = await h.seedBatch(T, { status: "PARSING", token: "a" });
    const b = await h.seedBatch(T, { status: "PARSING", token: "b" });
    const fileA = await h.seedFile(T, a);
    const fileB = await h.seedFile(T, b);

    // Hold both writers at their first document insert until both have read "nothing staged yet".
    let arrived = 0;
    let release!: () => void;
    const open = new Promise<void>((r) => (release = r));
    const barrier = async () => {
      arrived += 1;
      if (arrived >= 2) release();
      await Promise.race([open, new Promise((r) => setTimeout(r, 5000))]);
    };
    const real = h.svc.tenantTransaction.bind(h.svc);
    const wrapDelegate = (d: any) =>
      new Proxy(d, {
        get(t, p) {
          if (p === "createMany") {
            return async (...args: any[]) => {
              await barrier();
              return t.createMany(...args);
            };
          }
          const v = t[p];
          return typeof v === "function" ? v.bind(t) : v;
        },
      });
    const spy = jest.spyOn(h.svc, "tenantTransaction").mockImplementation(((fn: any) =>
      real((tx: any) =>
        fn(
          new Proxy(tx, {
            get(t, p) {
              if (p === "legacySalesDocument") return wrapDelegate(t.legacySalesDocument);
              const v = t[p];
              return typeof v === "function" ? v.bind(t) : v;
            },
          }),
        ),
      )) as any);

    let settled: PromiseSettledResult<unknown>[];
    try {
      settled = await Promise.allSettled([
        h.as(T, () =>
          writer.stageFile(stageInput({ tenantId: T, batchId: a, fileId: fileA }, read)),
        ),
        h.as(T, () =>
          writer.stageFile(stageInput({ tenantId: T, batchId: b, fileId: fileB }, read)),
        ),
      ]);
    } finally {
      spy.mockRestore();
    }

    const raw = settled
      .filter((s): s is PromiseRejectedResult => s.status === "rejected")
      .map((s) => (s.reason as { code?: string; name?: string }) ?? {})
      .filter((e) => e.code === "P2002" || e.name === "PrismaClientKnownRequestError");
    expect(raw).toEqual([]);

    // Every document is stored once, in one of the two batches; the batch that did not get one says why (SA-1346 M1:
    // the chunk is retried once, so the loser reads the winner's rows and records coded DUPLICATE_DOCUMENT issues).
    expect((await docsIn(a)) + (await docsIn(b))).toBe(2);
    const loser = (await docsIn(a)) < 2 ? a : b;
    expect(await docsIn(loser)).toBe(0);
    expect(
      await h.count(
        `SELECT count(*)::int AS n FROM "LegacyImportIssue" WHERE "batchId" = $1 AND "code" = 'DUPLICATE_DOCUMENT'`,
        loser,
      ),
    ).toBe(2);
    expect(await issuesIn(loser)).toBe(2);
  });

  it("M1: a second unique-key error on the retry fails that file with the coded DOCUMENT_STAGED_CONCURRENTLY, never UNEXPECTED", async () => {
    const T = await h.tenant("m1b");
    const files = { f: salesCsv(rowsFor("7001", "7002")) };
    const batchId = await parsingBatch(T, "tok-m1b", "f");
    const p2002 = () =>
      Object.assign(
        new Error("Unique constraint failed on the fields: (tenantId,source,sourceKey)"),
        { code: "P2002" },
      );
    let inserts = 0;
    const real = h.svc.tenantTransaction.bind(h.svc);
    const spy = jest.spyOn(h.svc, "tenantTransaction").mockImplementation(((fn: any) =>
      real((tx: any) =>
        fn(
          new Proxy(tx, {
            get(t, p) {
              if (p === "legacySalesDocument") {
                return new Proxy(t.legacySalesDocument, {
                  get(dt, dp) {
                    if (dp === "createMany") {
                      return async () => {
                        inserts += 1;
                        throw p2002();
                      };
                    }
                    const v = dt[dp];
                    return typeof v === "function" ? v.bind(dt) : v;
                  },
                });
              }
              const v = t[p];
              return typeof v === "function" ? v.bind(t) : v;
            },
          }),
        ),
      )) as any);
    try {
      await h.as(T, () =>
        runnerFor(files).run({ tenantId: T, batchId, token: "tok-m1b", dateOrder: "MDY" }),
      );
    } finally {
      spy.mockRestore();
    }
    expect(inserts).toBe(2); // the chunk is tried once and retried once
    const batch = await h.prisma.legacyImportBatch.findFirstOrThrow({ where: { id: batchId } });
    expect(batch.status).toBe("FAILED"); // its only file failed
    expect(JSON.stringify(batch.counts)).not.toContain("UNEXPECTED");
    const file = await h.prisma.legacyImportFile.findFirstOrThrow({ where: { batchId } });
    expect(file.parseStatus).toBe("FAILED");
    const issues = await h.prisma.legacyImportIssue.findMany({ where: { batchId } });
    expect(issues.map((i) => [i.severity, i.code])).toEqual([
      ["ERROR", "DOCUMENT_STAGED_CONCURRENTLY"],
    ]);
    expect(await docsIn(batchId)).toBe(0);
  });

  describe("IF-3a: a history file meets an opening item", () => {
    const openItems = (T: string, source: string, number = "1001") =>
      h.as(T, () =>
        new OpeningItemsService(h.svc, { getEffectiveMode: async () => "on" } as any).upload(
          "acme-user",
          { cutoverDate: "2026-11-30", source: source as any },
          {
            bytes: Buffer.from(
              `Customer,Number,Date,Due Date,Open Balance\r\nAcme Foods,${number},9/15/2026,10/15/2026,75.00\r\n`,
            ),
            fileName: "acme-open-items.csv",
          },
        ),
      );
    const history = async (T: string, number = "1001") => {
      const batchId = await h.seedBatch(T, { status: "PARSING" });
      const fileId = await h.seedFile(T, batchId);
      const read = await readRows([
        acmeRow(number, "Acme Foods", "9/15/2026", "Widget", "15", "5.00", "75.00"),
      ]);
      await h.as(T, () => writer.stageFile(stageInput({ tenantId: T, batchId, fileId }, read)));
      return batchId;
    };
    const issueCodes = (batchId: string) =>
      h.prisma.legacyImportIssue
        .findMany({ where: { batchId } })
        .then((r) => r.map((i) => [i.severity, i.code, i.message]));
    const env = process.env.LEGACY_IMPORT_ENABLED;
    beforeAll(() => {
      process.env.LEGACY_IMPORT_ENABLED = "true";
    });
    afterAll(() => {
      process.env.LEGACY_IMPORT_ENABLED = env;
    });

    it("a later history file under the same source carries invoice 1001: still 1 staged row for 1001", async () => {
      const T = await h.tenant("oi-same");
      await openItems(T, "QUICKBOOKS");
      const batchId = await history(T);
      expect(
        await h.count(
          `SELECT count(*)::int AS n FROM "LegacySalesDocument" WHERE "tenantId" = $1 AND "sourceNumber" = '1001'`,
          T,
        ),
      ).toBe(1);
      expect(await issueCodes(batchId)).toEqual([
        [
          "ERROR",
          "OPENING_ITEM_MATCH",
          expect.stringContaining("already brought in as an open item"),
        ],
      ]);
    });

    it("a later history file under another source carries A's invoice 1001: an ERROR and 0 new rows", async () => {
      const T = await h.tenant("oi-other");
      await openItems(T, OTHER_SOURCE);
      const batchId = await history(T);
      expect(await docsIn(batchId)).toBe(0);
      expect(await issueCodes(batchId)).toEqual([
        [
          "ERROR",
          "OPENING_ITEM_MATCH",
          expect.stringContaining("already brought in as an open item"),
        ],
      ]);
    });

    // R-1442 (mac-2) / R-1482: the cross-source match uses PR 2's normalised number on BOTH sides, prefilter included.
    it("R-1442 history after opening: open item 'INV  7' under another source meets history 'INV 7'", async () => {
      const T = await h.tenant("oi-space-h");
      await openItems(T, OTHER_SOURCE, "INV  7");
      const batchId = await history(T, "INV 7");
      expect(await docsIn(batchId)).toBe(0);
      expect((await issueCodes(batchId)).map((i) => i[1])).toEqual(["OPENING_ITEM_MATCH"]);
    });

    it("R-1442 opening after history: history 'INV  7' meets open item 'INV 7' under another source", async () => {
      const T = await h.tenant("oi-space-o");
      await history(T, "INV  7");
      const view = await openItems(T, OTHER_SOURCE, "INV 7");
      expect(view.staged).toBe(0);
      expect((await issueCodes(view.batchId)).map((i) => i[1])).toContain("OPENING_ITEM_MATCH");
    });

    // R-1442 M1 controls: case alone (no spacing difference) still matches in each direction.
    it("R-1442 control, history after opening: open item 'INV 7' meets history 'inv 7'", async () => {
      const T = await h.tenant("oi-case-h");
      await openItems(T, OTHER_SOURCE, "INV 7");
      const batchId = await history(T, "inv 7");
      expect(await docsIn(batchId)).toBe(0);
      expect((await issueCodes(batchId)).map((i) => i[1])).toEqual(["OPENING_ITEM_MATCH"]);
    });

    it("R-1442 control, opening after history: history 'INV 7' meets open item 'inv 7'", async () => {
      const T = await h.tenant("oi-case-o");
      await history(T, "INV 7");
      const view = await openItems(T, OTHER_SOURCE, "inv 7");
      expect(view.staged).toBe(0);
      expect((await issueCodes(view.batchId)).map((i) => i[1])).toContain("OPENING_ITEM_MATCH");
    });
  });
});
