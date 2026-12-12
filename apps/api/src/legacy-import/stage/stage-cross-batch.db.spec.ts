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
import * as dbLocks from "../../common/db-locks";
import { summarizeBatchFiles } from "./stage-summary";
import { documentContentHash } from "./document-hash";
import { STAGE_DOCUMENT_CHUNK } from "./stage-constants";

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
    const openItems = (
      T: string,
      source: string,
      number = "1001",
      o: { customer?: string; balance?: string } = {},
    ) =>
      h.as(T, () =>
        new OpeningItemsService(h.svc, { getEffectiveMode: async () => "on" } as any).upload(
          "acme-user",
          { cutoverDate: "2026-11-30", source: source as any },
          {
            bytes: Buffer.from(
              `Customer,Number,Date,Due Date,Open Balance\r\n${o.customer ?? "Acme Foods"},${number},9/15/2026,10/15/2026,${o.balance ?? "75.00"}\r\n`,
            ),
            fileName: "acme-open-items.csv",
          },
        ),
      );
    const openingView = (batchId: string) =>
      new OpeningItemsService(h.svc, { getEffectiveMode: async () => "on" } as any).summary(
        batchId,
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

    /** The staged rows of one number, each with its line count and the contribution columns PR-8 added. */
    const rowsOf = async (T: string, number = "1001") =>
      (
        await h.prisma.legacySalesDocument.findMany({
          where: { tenantId: T, sourceNumber: number },
          include: { _count: { select: { lines: true } } },
        })
      ).map((r) => ({
        lines: r._count.lines,
        sourceBalance: r.sourceBalance === null ? null : r.sourceBalance.toString(),
        linesTotal: r.linesTotal.toString(),
        batchId: r.batchId,
        openingBatchId: r.openingBatchId,
      }));

    it("PR-9 history then open items is one row with lines and the open balance", async () => {
      const T = await h.tenant("pr9-ho");
      const hist = await history(T);
      const view = await openItems(T, "QUICKBOOKS", "1001", { balance: "10.00" });
      expect(await rowsOf(T)).toEqual([
        {
          lines: 1,
          sourceBalance: "10",
          linesTotal: "75",
          batchId: hist,
          openingBatchId: view.batchId,
        },
      ]);
      expect(view.errors).toBe(0);
    });

    it("PR-9 open items then history attaches the lines", async () => {
      const T = await h.tenant("pr9-oh");
      const view = await openItems(T, "QUICKBOOKS");
      const hist = await history(T);
      expect(await rowsOf(T)).toEqual([
        {
          lines: 1,
          sourceBalance: "75",
          linesTotal: "75",
          batchId: view.batchId,
          openingBatchId: view.batchId,
        },
      ]);
      expect(await issueCodes(hist)).toEqual([]);
      // a re-export of the same history file changes nothing
      const again = await history(T);
      expect((await rowsOf(T))[0]!.lines).toBe(1);
      expect((await issueCodes(again)).map((i) => i[0])).not.toContain("ERROR");
    });

    it("PR-9 same number, another customer never merges", async () => {
      const T = await h.tenant("pr9-cust");
      const hist = await history(T);
      const view = await openItems(T, "QUICKBOOKS", "1001", { customer: "Acme Bakery" });
      expect(await rowsOf(T)).toEqual([
        { lines: 1, sourceBalance: null, linesTotal: "75", batchId: hist, openingBatchId: null },
      ]);
      const issues = await issueCodes(view.batchId);
      expect(issues).toHaveLength(1);
      expect(issues[0]![0]).toBe("ERROR");
      expect(issues[0]![2]).toContain("Acme Foods");
      expect(issues[0]![2]).toContain("Acme Bakery");
    });

    it("PR-9 removing one batch keeps the other's contribution", async () => {
      const T = await h.tenant("pr9-rm");
      const hist = await history(T);
      await h.as(T, () =>
        h.svc.tenantTransaction((tx: any) =>
          tx.legacyImportBatch.update({ where: { id: hist }, data: { status: "STAGED" } }),
        ),
      );
      const view = await openItems(T, "QUICKBOOKS", "1001", { balance: "10.00" });
      // the opening batch goes: the history row and its lines stay, the balance leaves with it
      await h.as(T, () => batches.remove(view.batchId));
      expect(await rowsOf(T)).toEqual([
        { lines: 1, sourceBalance: null, linesTotal: "75", batchId: hist, openingBatchId: null },
      ]);
      // staged again, then the history batch goes: the open balance stays as the opening batch's own row
      const again = await openItems(T, "QUICKBOOKS", "1001", { balance: "10.00" });
      await h.as(T, () => batches.remove(hist));
      expect(await rowsOf(T)).toEqual([
        {
          lines: 0,
          sourceBalance: "10",
          linesTotal: "0",
          batchId: again.batchId,
          openingBatchId: again.batchId,
        },
      ]);
    });

    /** Stages `rows` as one file into `into` (a new STAGED-able history batch when omitted). */
    const stageRows = async (T: string, rows: string[][], into?: string) => {
      const batchId = into ?? (await h.seedBatch(T, { status: "PARSING" }));
      const fileId = await h.seedFile(T, batchId);
      const read = await readRows(rows);
      await h.as(T, () => writer.stageFile(stageInput({ tenantId: T, batchId, fileId }, read)));
      return batchId;
    };
    const settle = (T: string, id: string) =>
      h.as(T, () =>
        h.svc.tenantTransaction((tx: any) =>
          tx.legacyImportBatch.update({ where: { id }, data: { status: "STAGED" } }),
        ),
      );
    const credit = (n: string, total = "25.00") =>
      acmeRow(n, "Acme Foods", "9/15/2026", "Widget", "-1", total, `-${total}`);

    it("PR-9 a credit memo reconciles whichever file comes first", async () => {
      const A = await h.tenant("pr9-cm-ho");
      await stageRows(A, [credit("CM-1")]);
      const ho = await openItems(A, "QUICKBOOKS", "CM-1", { balance: "-25.00" });
      expect(ho.reconcile.overall.matches).toBe(true);
      expect(ho.reconcile.overall.staged.net).toBe(-25);
      const B = await h.tenant("pr9-cm-oh");
      const oh = await openItems(B, "QUICKBOOKS", "CM-1", { balance: "-25.00" });
      await stageRows(B, [credit("CM-1")]);
      const again = await h.as(B, () => openingView(oh.batchId));
      expect(again.reconcile.overall.staged.net).toBe(-25);
      const kinds = await h.prisma.legacySalesDocument.findMany({
        where: { tenantId: { in: [A, B] }, sourceNumber: "CM-1" },
        select: { kind: true },
      });
      expect(kinds.map((k) => k.kind)).toEqual(["CREDIT_MEMO", "CREDIT_MEMO"]);
    });

    it("PR-9 open items first, then history, then the open-items batch goes: the row and its lines stay with history", async () => {
      const T = await h.tenant("pr9-ohr");
      const view = await openItems(T, "QUICKBOOKS");
      const hist = await history(T);
      await settle(T, hist);
      await h.as(T, () => batches.remove(view.batchId));
      expect(await rowsOf(T)).toEqual([
        { lines: 1, sourceBalance: null, linesTotal: "75", batchId: hist, openingBatchId: null },
      ]);
    });

    it("PR-9 a history batch sees and confirms the documents it merged into an open-items row", async () => {
      const T = await h.tenant("pr9-conf");
      await openItems(T, "QUICKBOOKS");
      const hist = await history(T);
      await settle(T, hist);
      const files = await h.as(T, () => summarizeBatchFiles(h.svc, hist));
      expect(files.map((f) => [f.documents, f.total])).toEqual([[1, 75]]);
      await expect(h.as(T, () => batches.confirm(hist))).resolves.toMatchObject({
        status: "CONFIRMED",
      });
    });

    it("PR-9 two files of one history batch with the same document never let the last one win", async () => {
      const T = await h.tenant("pr9-two");
      await openItems(T, "QUICKBOOKS");
      const row = (qty: string, total: string) =>
        acmeRow("1001", "Acme Foods", "9/15/2026", "Widget", qty, "5.00", total);
      const hist = await stageRows(T, [row("15", "75.00")]);
      await stageRows(T, [row("10", "50.00")], hist);
      expect(await rowsOf(T)).toEqual([
        expect.objectContaining({ lines: 0, linesTotal: "0", sourceBalance: "75" }),
      ]);
      expect((await issueCodes(hist)).map((i) => i[1])).toContain("DUPLICATE_KEY_CONFLICT");
      // the same content twice is stored once
      const U = await h.tenant("pr9-two-same");
      await openItems(U, "QUICKBOOKS");
      const same = await stageRows(U, [row("15", "75.00")]);
      await stageRows(U, [row("15", "75.00")], same);
      expect((await rowsOf(U))[0]).toMatchObject({ lines: 1, linesTotal: "75" });
    });

    it("PR-9 a history chunk that attaches to another batch's row takes the business lock", async () => {
      const T = await h.tenant("pr9-lock");
      await openItems(T, "QUICKBOOKS");
      const spy = jest.spyOn(dbLocks, "advisoryXactLock");
      try {
        await history(T);
        expect(spy.mock.calls.map((c) => c[2])).toContain(`opening-items:${T}`);
      } finally {
        spy.mockRestore();
      }
    });

    // W-1890. These three cases need the open-item setup above, so they live here and not in stage-writer.db.spec.ts.
    const widgetRow = (number: string) =>
      acmeRow(number, "Acme Foods", "9/15/2026", "Widget", "15", "5.00", "75.00");
    /** This batch's lines on the row(s) of one number (a row of another batch carries them after an attach). */
    const linesOn = (T: string, number: string, batchId: string) =>
      h.count(
        `SELECT count(*)::int AS n FROM "LegacySalesLine" l JOIN "LegacySalesDocument" d ON d."id" = l."documentId" WHERE d."tenantId" = $1 AND d."sourceNumber" = $2 AND l."batchId" = $3`,
        T,
        number,
        batchId,
      );
    const contentHashOf = async (T: string, number: string) =>
      (
        await h.prisma.legacySalesDocument.findFirstOrThrow({
          where: { tenantId: T, sourceNumber: number },
          select: { contentHash: true },
        })
      ).contentHash;

    it("a file that fails after its first chunk leaves no lines on another batch's open item", async () => {
      const T = await h.tenant("w1890-fail");
      await openItems(T, "QUICKBOOKS", "1001", { balance: "75.00" });
      const linesTotalBefore = (await rowsOf(T))[0]!.linesTotal;
      // chunk 1 = 1001 (attaches its line to the open item) + 249 more; chunk 2 = the one document 9999, whose insert fails twice
      const rows = [
        widgetRow("1001"),
        ...Array.from({ length: STAGE_DOCUMENT_CHUNK - 1 }, (_, i) =>
          widgetRow(`2${String(i).padStart(3, "0")}`),
        ),
        widgetRow("9999"),
      ];
      const batchId = await h.seedBatch(T, { status: "PARSING" });
      const fileId = await h.seedFile(T, batchId);
      const read = await readRows(rows);
      const p2002 = () =>
        Object.assign(
          new Error("Unique constraint failed on the fields: (tenantId,source,sourceKey)"),
          {
            code: "P2002",
          },
        );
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
                        return async (args: any) => {
                          if (args.data.some((d: any) => d.sourceNumber === "9999")) throw p2002();
                          return dt.createMany(args);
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
      let outcome;
      try {
        outcome = await h.as(T, () =>
          writer.stageFile(stageInput({ tenantId: T, batchId, fileId }, read)),
        );
      } finally {
        spy.mockRestore();
      }
      expect(outcome).toMatchObject({ stored: 0, lines: 0, failed: true });
      expect(await docsIn(batchId)).toBe(0);
      // wrong value on master: 1 (chunk 1's line stays on the open item) and linesTotal "75"
      expect(await linesOn(T, "1001", batchId)).toBe(0);
      expect((await rowsOf(T, "1001"))[0]!.linesTotal).toBe(linesTotalBefore);
    });

    it("a stalled file re-run stores its history lines, not DUPLICATE_DOCUMENT", async () => {
      const T = await h.tenant("w1890-stall");
      await openItems(T, "QUICKBOOKS");
      const batchId = await h.seedBatch(T, { status: "PARSING" });
      const fileId = await h.seedFile(T, batchId);
      const read = await readRows([widgetRow("1001")]);
      const run = () =>
        h.as(T, () => writer.stageFile(stageInput({ tenantId: T, batchId, fileId }, read)));
      expect(await run()).toMatchObject({ stored: 1, lines: 1, duplicates: 0 });
      // the job stalled and Bull runs the same file again: wrong value on master is duplicates 1, stored 0
      expect(await run()).toMatchObject({ stored: 1, lines: 1, duplicates: 0 });
      expect((await issueCodes(batchId)).map((i) => i[1])).not.toContain("DUPLICATE_DOCUMENT");
      expect(await linesOn(T, "1001", batchId)).toBe(1);
      expect((await rowsOf(T))[0]).toMatchObject({ lines: 1, linesTotal: "75" });
    });

    it("a handed-over row's contentHash describes what it now holds", async () => {
      const doc = (await readRows([widgetRow("1001")])).documents[0]!;

      // open-item hand-over: history first, then the open balance, then the history batch goes; the row keeps no lines
      const A = await h.tenant("w1890-hash-o");
      const histA = await history(A);
      await settle(A, histA);
      await openItems(A, "QUICKBOOKS", "1001", { balance: "10.00" });
      const departingA = await contentHashOf(A, "1001");
      expect(departingA).toBe(documentContentHash(doc));
      await h.as(A, () => batches.remove(histA));
      expect((await rowsOf(A))[0]).toMatchObject({ lines: 0, linesTotal: "0" });
      expect(await contentHashOf(A, "1001")).toBe(documentContentHash({ ...doc, lines: [] }));
      expect(await contentHashOf(A, "1001")).not.toBe(departingA);

      // history hand-over: open items first, then the history lines, then the open-items batch goes; the lines stay
      const B = await h.tenant("w1890-hash-h");
      const view = await openItems(B, "QUICKBOOKS");
      const histB = await history(B);
      await settle(B, histB);
      const departingB = await contentHashOf(B, "1001");
      await h.as(B, () => batches.remove(view.batchId));
      expect((await rowsOf(B))[0]).toMatchObject({ lines: 1, linesTotal: "75" });
      expect(await contentHashOf(B, "1001")).toBe(documentContentHash(doc));
      expect(await contentHashOf(B, "1001")).not.toBe(departingB);
    });

    it("per-file delete never withdraws another file's lines of the same batch", async () => {
      const T = await h.tenant("w1890-two-files");
      // one open-items upload that carries both numbers
      await h.as(T, () =>
        new OpeningItemsService(h.svc, { getEffectiveMode: async () => "on" } as any).upload(
          "acme-user",
          { cutoverDate: "2026-11-30", source: "QUICKBOOKS" as any },
          {
            bytes: Buffer.from(
              "Customer,Number,Date,Due Date,Open Balance\r\nAcme Foods,1001,9/15/2026,10/15/2026,75.00\r\nAcme Foods,1002,9/15/2026,10/15/2026,75.00\r\n",
            ),
            fileName: "acme-open-items.csv",
          },
        ),
      );
      const batchId = await h.seedBatch(T, { status: "PARSING" });
      const file1 = await h.seedFile(T, batchId);
      const file2 = await h.seedFile(T, batchId);
      const read1 = await readRows([widgetRow("1001")]);
      const read2 = await readRows([widgetRow("1002")]);
      await h.as(T, () =>
        writer.stageFile(stageInput({ tenantId: T, batchId, fileId: file1 }, read1)),
      );
      await h.as(T, () =>
        writer.stageFile(stageInput({ tenantId: T, batchId, fileId: file2 }, read2)),
      );
      // file 1 runs again: it clears only its own key
      await h.as(T, () =>
        writer.stageFile(stageInput({ tenantId: T, batchId, fileId: file1 }, read1)),
      );
      expect(await linesOn(T, "1002", batchId)).toBe(1);
      expect((await rowsOf(T, "1002"))[0]).toMatchObject({ lines: 1, linesTotal: "75" });
      expect(await linesOn(T, "1001", batchId)).toBe(1);
    });

    // W-1890 round 1 pins. Values marked "expected, CI observes" are what master should give; none was observed here.
    /** Makes every insert of a document row that carries `number` fail with a unique-key error (twice = the file fails). */
    const failInsertOf = (number: string) => {
      const p2002 = () =>
        Object.assign(
          new Error("Unique constraint failed on the fields: (tenantId,source,sourceKey)"),
          { code: "P2002" },
        );
      const real = h.svc.tenantTransaction.bind(h.svc);
      return jest.spyOn(h.svc, "tenantTransaction").mockImplementation(((fn: any) =>
        real((tx: any) =>
          fn(
            new Proxy(tx, {
              get(t, p) {
                if (p === "legacySalesDocument") {
                  return new Proxy(t.legacySalesDocument, {
                    get(dt, dp) {
                      if (dp === "createMany") {
                        return async (args: any) => {
                          if (args.data.some((d: any) => d.sourceNumber === number)) throw p2002();
                          return dt.createMany(args);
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
    };
    /** `first` plus 249 more documents (one chunk), then `last`: a file whose second chunk is the one document `last`. */
    const twoChunkRows = (first: string, last: string) => [
      widgetRow(first),
      ...Array.from({ length: STAGE_DOCUMENT_CHUNK - 1 }, (_, i) =>
        widgetRow(`4${String(i).padStart(3, "0")}`),
      ),
      widgetRow(last),
    ];

    it("file 2 of a batch with the same key and different content does not replace file 1's lines", async () => {
      const T = await h.tenant("w1890-last-wins");
      await openItems(T, "QUICKBOOKS");
      const batchId = await h.seedBatch(T, { status: "PARSING" });
      const file1 = await h.seedFile(T, batchId);
      const file2 = await h.seedFile(T, batchId);
      const read1 = await readRows([widgetRow("1001")]);
      const read2 = await readRows([
        acmeRow("1001", "Acme Foods", "9/15/2026", "Widget", "10", "5.00", "50.00"),
      ]);
      await h.as(T, () =>
        writer.stageFile(stageInput({ tenantId: T, batchId, fileId: file1 }, read1)),
      );
      await h.as(T, () =>
        writer.stageFile(stageInput({ tenantId: T, batchId, fileId: file2 }, read2)),
      );
      // same values as "PR-9 two files of one history batch ..." above: neither file's lines are trusted
      // expected, CI observes (master): lines 0, linesTotal "0", sourceBalance "75", a DUPLICATE_KEY_CONFLICT issue
      expect(await rowsOf(T)).toEqual([
        expect.objectContaining({ lines: 0, linesTotal: "0", sourceBalance: "75" }),
      ]);
      expect((await issueCodes(batchId)).map((i) => i[1])).toContain("DUPLICATE_KEY_CONFLICT");
    });

    it("file 2 of a batch with the same key, same count and total but different lines is not stored", async () => {
      const T = await h.tenant("w1890-same-sum");
      await openItems(T, "QUICKBOOKS");
      const batchId = await h.seedBatch(T, { status: "PARSING" });
      const file1 = await h.seedFile(T, batchId);
      const file2 = await h.seedFile(T, batchId);
      const read1 = await readRows([widgetRow("1001")]);
      // one line, 75.00, item B: same count and total as file 1's one line of item A
      const read2 = await readRows([
        acmeRow("1001", "Acme Foods", "9/15/2026", "Gadget", "15", "5.00", "75.00"),
      ]);
      const out1 = await h.as(T, () =>
        writer.stageFile(stageInput({ tenantId: T, batchId, fileId: file1 }, read1)),
      );
      const out2 = await h.as(T, () =>
        writer.stageFile(stageInput({ tenantId: T, batchId, fileId: file2 }, read2)),
      );
      expect(out1).toMatchObject({ stored: 1, lines: 1 });
      // expected, CI observed at b87a751b7a: stored 1 and no issue (count and sum matched, so file 2 was counted present)
      expect(out2).toMatchObject({ stored: 0, lines: 0 });
      expect((await issueCodes(batchId)).map((i) => i[1])).toContain("DUPLICATE_KEY_CONFLICT");
      // same values as the neighbouring case: neither file's lines are trusted, the open item's own figures remain
      expect(await linesOn(T, "1001", batchId)).toBe(0);
      expect(await rowsOf(T)).toEqual([
        expect.objectContaining({ lines: 0, linesTotal: "0", sourceBalance: "75" }),
      ]);
    });

    it("an identical second file that fails leaves file 1's lines", async () => {
      const T = await h.tenant("w1890-identical-fails");
      await openItems(T, "QUICKBOOKS");
      const batchId = await h.seedBatch(T, { status: "PARSING" });
      const file1 = await h.seedFile(T, batchId);
      const file2 = await h.seedFile(T, batchId);
      const read1 = await readRows([widgetRow("1001")]);
      const read2 = await readRows(twoChunkRows("1001", "9999"));
      await h.as(T, () =>
        writer.stageFile(stageInput({ tenantId: T, batchId, fileId: file1 }, read1)),
      );
      const spy = failInsertOf("9999");
      let outcome;
      try {
        outcome = await h.as(T, () =>
          writer.stageFile(stageInput({ tenantId: T, batchId, fileId: file2 }, read2)),
        );
      } finally {
        spy.mockRestore();
      }
      expect(outcome).toMatchObject({ failed: true });
      // expected, CI observes (master): file 1's line and total stay; file 2 withdrew nothing of the identical document
      expect(await linesOn(T, "1001", batchId)).toBe(1);
      expect((await rowsOf(T, "1001"))[0]).toMatchObject({ lines: 1, linesTotal: "75" });
    });

    it("a failed file that inserted lines on another batch's rows withdraws them under the business lock", async () => {
      const T = await h.tenant("w1890-fail-lock");
      const numbers = Array.from(
        { length: STAGE_DOCUMENT_CHUNK },
        (_, i) => `3${String(i).padStart(3, "0")}`,
      );
      await h.as(T, () =>
        new OpeningItemsService(h.svc, { getEffectiveMode: async () => "on" } as any).upload(
          "acme-user",
          { cutoverDate: "2026-11-30", source: "QUICKBOOKS" as any },
          {
            bytes: Buffer.from(
              "Customer,Number,Date,Due Date,Open Balance\r\n" +
                numbers.map((n) => `Acme Foods,${n},9/15/2026,10/15/2026,75.00\r\n`).join(""),
            ),
            fileName: "acme-open-items.csv",
          },
        ),
      );
      // chunk 1 = exactly the open items' documents (all attach, the file owns no row); chunk 2 = 9999, which fails twice
      const batchId = await h.seedBatch(T, { status: "PARSING" });
      const fileId = await h.seedFile(T, batchId);
      const read = await readRows([...numbers.map(widgetRow), widgetRow("9999")]);
      const lockSpy = jest.spyOn(dbLocks, "advisoryXactLock");
      const failSpy = failInsertOf("9999");
      let outcome;
      try {
        outcome = await h.as(T, () =>
          writer.stageFile(stageInput({ tenantId: T, batchId, fileId }, read)),
        );
      } finally {
        failSpy.mockRestore();
      }
      const locks = lockSpy.mock.calls.filter((c) => c[2] === `opening-items:${T}`).length;
      lockSpy.mockRestore();
      expect(outcome).toMatchObject({ failed: true });
      expect(await docsIn(batchId)).toBe(0);
      // expected, CI observes (master): 1 lock call (the chunk-1 redo only) and 250 lines of this batch left on the rows.
      // After the fix: 2 (failFile takes the lock too) and 0 lines.
      expect(locks).toBe(2);
      expect(
        await h.count(
          `SELECT count(*)::int AS n FROM "LegacySalesLine" WHERE "tenantId" = $1 AND "batchId" = $2`,
          T,
          batchId,
        ),
      ).toBe(0);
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
