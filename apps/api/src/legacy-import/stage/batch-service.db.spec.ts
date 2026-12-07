/**
 * W-1437 A3: the batch service and the staging job end to end on real Postgres (the real tenant guard trigger, the real
 * writer and runner). Storage and the queue are in-memory fakes; every file is built in code from `acme` rows.
 *
 * SA-1338 guard 3 (a second LIVE batch with the same file hash is a coded 409, including two uploads racing), T34 at the
 * service (the job carries ids and a token), the job token (SA-1507 rule 5), T33's file half (confirm refuses a document
 * that another live batch holds), the confirm compare-and-set, remove and the issue CSV.
 */
import { randomUUID } from "crypto";
import { mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { Readable } from "stream";
import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import { describeDb } from "../../common/testing/db-spec";
import { makeStageHarness, type StageHarness } from "../testing/stage-db-harness";
import { acmeRow } from "../testing/stage-fixtures";
import { salesCsv } from "../testing/synthetic-sales-file";
import { LegacyBatchService } from "./legacy-batch.service";
import { hashJobToken, type StageJobData } from "./stage-job";
import { StageRunner } from "./stage-runner";
import { StageWriter } from "./stage-writer";

const codeOf = (e: any) => e?.response?.code;

describeDb("W-1437 A3 batch service + staging job (real Postgres)", () => {
  let h: StageHarness;
  let dir: string;
  let A: string;
  let B: string;
  const stored = new Map<string, Buffer>();
  const deleted: string[] = [];
  const queued: StageJobData[] = [];
  let failEnqueue = false;
  let svc: LegacyBatchService;
  let runner: StageRunner;

  const storage = {
    uploadFromFile: async (key: string, path: string) => {
      stored.set(key, await readFile(path));
      return key;
    },
    downloadStream: async (key: string) => Readable.from([stored.get(key) as Buffer]),
    delete: async (key: string) => {
      deleted.push(key);
      stored.delete(key);
    },
  };
  const jobs = {
    enqueue: async (d: StageJobData) => {
      if (failEnqueue) throw new Error("redis down");
      queued.push(d);
      return { jobId: "1" };
    },
  };

  beforeAll(async () => {
    h = await makeStageHarness("batch");
    dir = await mkdtemp(join(tmpdir(), "a3-batch-"));
    svc = new LegacyBatchService(h.svc, storage as any, jobs as any);
    runner = new StageRunner(h.svc, storage as any, new StageWriter(h.svc));
    A = await h.tenant("a");
    B = await h.tenant("b");
  }, 120_000);
  afterAll(async () => {
    await h?.dispose();
    if (dir) await rm(dir, { recursive: true, force: true });
  }, 120_000);

  /** One document per invoice number, so each call builds a file of its own (its own SHA-256). */
  const rowsFor = (invoice: string, date = "1/5/2025", total = "10.00") => [
    acmeRow(invoice, "Acme Foods", date, "Widget", "2", "5.00", total),
  ];

  async function upload(tenant: string, batchId: string, rows: string[][], name = "acme.csv") {
    const path = join(dir, `${randomUUID()}.csv`);
    const bytes = salesCsv(rows);
    await writeFile(path, bytes);
    return h.as(tenant, () =>
      svc.addFile(batchId, { path, originalname: name, size: bytes.length }),
    );
  }
  const newBatch = (tenant: string, cutoverDate?: string) =>
    h.as(tenant, () => svc.create("acme-user", { cutoverDate }));
  const view = (tenant: string, id: string) => h.as(tenant, () => svc.view(id));

  /** create, upload, start, run the queued job: the whole path of one batch. */
  async function stageBatch(tenant: string, rows: string[][][], cutoverDate?: string) {
    const b = await newBatch(tenant, cutoverDate);
    for (const r of rows) await upload(tenant, b.id, r);
    await h.as(tenant, () => svc.start(b.id, "MDY"));
    const job = queued[queued.length - 1]!;
    await h.as(job.tenantId, () => runner.run(job));
    return b.id;
  }

  describe("guard 3: a second live batch for the same tenant and file hash is a coded 409", () => {
    it("the same file in a second live batch is refused with the live batch's id; nothing is stored", async () => {
      const rows = rowsFor("g3-1");
      const first = await newBatch(A);
      await upload(A, first.id, rows);
      const second = await newBatch(A);
      const before = stored.size;
      const dup = upload(A, second.id, rows);
      await expect(dup).rejects.toBeInstanceOf(ConflictException);
      await expect(dup).rejects.toMatchObject({
        response: expect.objectContaining({
          code: API_ERROR_CODES.LEGACY_IMPORT_DUPLICATE_FILE,
          batchId: first.id,
        }),
      });
      expect(stored.size).toBe(before);
      expect((await view(A, second.id)).files).toHaveLength(0);
    });

    it("a removed batch and a failed batch no longer hold the hash; another business may upload the same file", async () => {
      const rows = rowsFor("g3-2");
      const first = await newBatch(A);
      await upload(A, first.id, rows);
      await h.as(A, () => svc.remove(first.id));
      const second = await newBatch(A);
      await expect(upload(A, second.id, rows)).resolves.toMatchObject({
        fileId: expect.any(String),
      });
      await h.as(A, () =>
        h.svc.tenantTransaction((tx: any) =>
          tx.legacyImportBatch.updateMany({ where: { id: second.id }, data: { status: "FAILED" } }),
        ),
      );
      const third = await newBatch(A);
      await expect(upload(A, third.id, rows)).resolves.toBeDefined();
      const other = await newBatch(B);
      await expect(upload(B, other.id, rows)).resolves.toBeDefined();
    });

    it("two uploads of one file at the same moment: exactly one is stored, the other is the coded 409", async () => {
      const rows = rowsFor("g3-race");
      const x = await newBatch(A);
      const y = await newBatch(A);
      const results = await Promise.allSettled([upload(A, x.id, rows), upload(A, y.id, rows)]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
      expect(codeOf(lost.reason)).toBe(API_ERROR_CODES.LEGACY_IMPORT_DUPLICATE_FILE);
    });
  });

  describe("start and the job (T34, SA-1507 rule 5)", () => {
    it("with an order chosen, the job keys are exactly the ids, the token and dateOrder", async () => {
      const b = await newBatch(A);
      await upload(A, b.id, rowsFor("job-chosen"));
      await h.as(A, () => svc.start(b.id, "DMY"));
      const job = queued[queued.length - 1]!;
      expect(Object.keys(job).sort()).toEqual(["batchId", "dateOrder", "tenantId", "token"]);
      expect(job).toMatchObject({ dateOrder: "DMY" });
    });

    it("start queues ids and a token only; the batch holds the token's hash and the view never shows it", async () => {
      const b = await newBatch(A);
      await upload(A, b.id, rowsFor("job-1"));
      await h.as(A, () => svc.start(b.id));
      const job = queued[queued.length - 1]!;
      expect(Object.keys(job).sort()).toEqual(["batchId", "tenantId", "token"]);
      expect(job).toMatchObject({ tenantId: A, batchId: b.id });
      expect(JSON.stringify(job)).not.toMatch(/Acme|Widget|csv/);
      const row = await h.prisma.legacyImportBatch.findUniqueOrThrow({ where: { id: b.id } });
      expect(row.status).toBe("PARSING");
      expect(row.jobTokenHash).toBe(hashJobToken(job.token));
      expect(JSON.stringify(await view(A, b.id))).not.toContain(row.jobTokenHash as string);
      await expect(h.as(A, () => svc.start(b.id, "MDY"))).rejects.toMatchObject({
        response: expect.objectContaining({ code: API_ERROR_CODES.LEGACY_IMPORT_BATCH_STATE }),
      });
    });

    it("a queue failure puts the batch back to UPLOADED with no token", async () => {
      const b = await newBatch(A);
      await upload(A, b.id, rowsFor("job-2"));
      failEnqueue = true;
      await expect(h.as(A, () => svc.start(b.id, "MDY"))).rejects.toThrow("redis down");
      failEnqueue = false;
      const row = await h.prisma.legacyImportBatch.findUniqueOrThrow({ where: { id: b.id } });
      expect([row.status, row.jobTokenHash]).toEqual(["UPLOADED", null]);
    });

    it("the job stages the file, the batch reads STAGED with the token cleared, and the per-file summary adds up", async () => {
      const id = await stageBatch(A, [
        [...rowsFor("run-1", "3/1/2023"), ...rowsFor("run-2", "3/2/2023", "20.00")],
        rowsFor("run-3", "4/1/2024", "5.50"),
      ]);
      const row = await h.prisma.legacyImportBatch.findUniqueOrThrow({ where: { id } });
      expect([row.status, row.jobTokenHash, row.progress]).toEqual(["STAGED", null, 100]);
      expect(row.counts).toMatchObject({ stored: 3, lines: 3, files: 2, failedFiles: 0 });
      const v = await view(A, id);
      expect(v.files.map((f) => [f.years, f.documents, f.total, f.parseStatus])).toEqual([
        [[2023], 2, 30, "STAGED"],
        [[2024], 1, 5.5, "STAGED"],
      ]);
    });

    it("a job with a wrong token, or for a tenant that is not the context's, writes nothing", async () => {
      const b = await newBatch(A);
      await upload(A, b.id, rowsFor("tok-1"));
      await h.as(A, () => svc.start(b.id, "MDY"));
      const job = queued[queued.length - 1]!;
      await expect(h.as(A, () => runner.run({ ...job, token: "wrong" }))).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      await expect(h.as(B, () => runner.run(job))).rejects.toBeInstanceOf(ForbiddenException);
      const row = await h.prisma.legacyImportBatch.findUniqueOrThrow({ where: { id: b.id } });
      expect(row.status).toBe("PARSING");
      expect(
        await h.count(
          `SELECT count(*)::int AS n FROM "LegacySalesDocument" WHERE "batchId" = $1`,
          b.id,
        ),
      ).toBe(0);
      // the right token still runs it
      await h.as(A, () => runner.run(job));
      expect((await view(A, b.id)).status).toBe("STAGED");
    });

    it("a file that is not a known layout fails on its own: an issue row, the other file stages, the batch is STAGED", async () => {
      const b = await newBatch(A);
      await upload(A, b.id, rowsFor("mix-1"));
      const badPath = join(dir, `${randomUUID()}.csv`);
      await writeFile(badPath, "Not,A,Known,Layout\r\n1,2,3,4\r\n");
      await h.as(A, () => svc.addFile(b.id, { path: badPath, originalname: "bad.csv", size: 30 }));
      await h.as(A, () => svc.start(b.id, "MDY"));
      await h.as(A, () => runner.run(queued[queued.length - 1]!));
      const v = await view(A, b.id);
      expect(v.status).toBe("STAGED");
      expect(v.files.map((f) => [f.parseStatus, f.documents]).sort()).toEqual([
        ["FAILED", 0],
        ["STAGED", 1],
      ]);
      const issues = await h.as(A, () => svc.issues(b.id, {}));
      expect(issues.items).toEqual([
        expect.objectContaining({ code: "FILE_REFUSED", severity: "ERROR" }),
      ]);
    });

    it("when every file is refused the batch is FAILED, with the token cleared", async () => {
      const b = await newBatch(A);
      const badPath = join(dir, `${randomUUID()}.csv`);
      await writeFile(badPath, "Nope\r\nx\r\n");
      await h.as(A, () => svc.addFile(b.id, { path: badPath, originalname: "bad.csv", size: 9 }));
      await h.as(A, () => svc.start(b.id, "MDY"));
      await h.as(A, () => runner.run(queued[queued.length - 1]!));
      const row = await h.prisma.legacyImportBatch.findUniqueOrThrow({ where: { id: b.id } });
      expect([row.status, row.jobTokenHash]).toEqual(["FAILED", null]);
    });
  });

  describe("a batch blocked for date order is answered by start with a chosen order (R-2570)", () => {
    const ambiguous = (n: string) => [
      acmeRow(`${n}-1`, "Acme Foods", "01/02/2025", "Widget", "2", "5.00", "10.00"),
      acmeRow(`${n}-2`, "Acme Foods", "03/04/2025", "Widget", "2", "5.00", "10.00"),
    ];

    it("blocked, then start with DMY, then staged with day-first dates", async () => {
      const b = await newBatch(A);
      await upload(A, b.id, ambiguous("do"));
      await h.as(A, () => svc.start(b.id));
      await h.as(A, () => runner.run(queued[queued.length - 1]!));
      expect((await view(A, b.id)).status).toBe("FAILED");
      await h.as(A, () => svc.start(b.id, "DMY"));
      await h.as(A, () => runner.run(queued[queued.length - 1]!));
      expect((await view(A, b.id)).status).toBe("STAGED");
      const docs = await h.prisma.legacySalesDocument.findMany({ where: { batchId: b.id } });
      expect(docs.map((d: any) => d.docDate.toISOString().slice(0, 10)).sort()).toEqual([
        "2025-02-01",
        "2025-04-03",
      ]);
    });

    it("a restart runs guard 3 too: the same file in another live batch is a 409 and the batch stays FAILED", async () => {
      const rows = ambiguous("do4");
      const x = await newBatch(A);
      await upload(A, x.id, rows);
      await h.as(A, () => svc.start(x.id));
      await h.as(A, () => runner.run(queued[queued.length - 1]!));
      expect((await view(A, x.id)).status).toBe("FAILED");
      const y = await newBatch(A);
      await upload(A, y.id, rows); // X is FAILED, so it no longer holds the hash
      await expect(h.as(A, () => svc.start(x.id, "DMY"))).rejects.toMatchObject({
        response: expect.objectContaining({
          code: API_ERROR_CODES.LEGACY_IMPORT_DUPLICATE_FILE,
          batchId: y.id,
        }),
      });
      expect((await view(A, x.id)).status).toBe("FAILED");
    });

    it("a chosen order outside the allow-list in the job data is dropped at the worker", async () => {
      const b = await newBatch(A);
      await upload(A, b.id, ambiguous("do3"));
      await h.as(A, () => svc.start(b.id));
      const job = { ...queued[queued.length - 1]!, dateOrder: "YMD" } as any;
      await h.as(A, () => runner.run(job));
      expect((await view(A, b.id)).status).toBe("FAILED");
    });

    it("a FAILED batch with another reason, or with no order given, is still refused", async () => {
      const b = await newBatch(A);
      await upload(A, b.id, ambiguous("do2"));
      await h.as(A, () => svc.start(b.id));
      await h.as(A, () => runner.run(queued[queued.length - 1]!));
      await expect(h.as(A, () => svc.start(b.id))).rejects.toMatchObject({
        response: expect.objectContaining({ code: API_ERROR_CODES.LEGACY_IMPORT_BATCH_STATE }),
      });
      const bad = await newBatch(A);
      const badPath = join(dir, `${randomUUID()}.csv`);
      await writeFile(badPath, "Nope\r\nx\r\n");
      await h.as(A, () => svc.addFile(bad.id, { path: badPath, originalname: "bad.csv", size: 9 }));
      await h.as(A, () => svc.start(bad.id));
      await h.as(A, () => runner.run(queued[queued.length - 1]!));
      await expect(h.as(A, () => svc.start(bad.id, "DMY"))).rejects.toMatchObject({
        response: expect.objectContaining({ code: API_ERROR_CODES.LEGACY_IMPORT_BATCH_STATE }),
      });
    });
  });

  describe("confirm (compare-and-set) and T33's file half", () => {
    it("STAGED -> CONFIRMED once; a second confirm and a confirm of an unstaged batch are 409s", async () => {
      const id = await stageBatch(A, [rowsFor("cf-1")]);
      const done = await h.as(A, () => svc.confirm(id));
      expect(done.status).toBe("CONFIRMED");
      expect(done.confirmedAt).toBeInstanceOf(Date);
      await expect(h.as(A, () => svc.confirm(id))).rejects.toMatchObject({
        response: expect.objectContaining({ code: API_ERROR_CODES.LEGACY_IMPORT_BATCH_STATE }),
      });
      const fresh = await newBatch(A);
      await expect(h.as(A, () => svc.confirm(fresh.id))).rejects.toMatchObject({
        response: expect.objectContaining({ code: API_ERROR_CODES.LEGACY_IMPORT_BATCH_STATE }),
      });
    });

    it("a batch that staged no document cannot be confirmed (never '0 imported')", async () => {
      const id = await stageBatch(A, [rowsFor("cf-2", "1/5/2030")], "2025-12-31");
      expect((await view(A, id)).status).toBe("STAGED");
      await expect(h.as(A, () => svc.confirm(id))).rejects.toMatchObject({
        response: expect.objectContaining({ code: API_ERROR_CODES.LEGACY_IMPORT_NOTHING_STAGED }),
      });
    });

    it("C5: an overlapping re-export confirms after the first is CONFIRMED; the shared document is stored once", async () => {
      const first = await stageBatch(A, [rowsFor("t33-1")]);
      const second = await stageBatch(A, [[...rowsFor("t33-1"), ...rowsFor("t33-2")]]);
      expect((await h.as(A, () => svc.issues(second, {}))).items).toEqual([
        expect.objectContaining({ code: "DUPLICATE_DOCUMENT" }),
      ]);
      await h.as(A, () => svc.confirm(first));
      await expect(h.as(A, () => svc.confirm(second))).resolves.toMatchObject({
        status: "CONFIRMED",
      });
      expect(
        await h.count(
          `SELECT count(*)::int AS n FROM "LegacySalesDocument" WHERE "tenantId" = $1 AND "sourceKey" ILIKE '%t33-%'`,
          A,
        ),
      ).toBe(2);
    });

    it("S3: a batch with no cutover takes the business's opening cutover; a document after it is held; another day is refused", async () => {
      const T = await h.tenant("s3");
      const opening = await h.seedBatch(T, { cutoverDate: "2025-12-31", status: "STAGED" });
      await h.as(T, () =>
        h.svc.tenantTransaction((tx: any) =>
          tx.legacyImportFile.create({
            data: {
              batchId: opening,
              kind: "OPEN_ITEMS",
              adapterKey: "open-items",
              adapterVersion: 1,
              fileName: "acme-open.csv",
              fileSha256: randomUUID().replace(/-/g, ""),
              fileBytes: 1,
            },
          }),
        ),
      );
      const id = await stageBatch(T, [
        [...rowsFor("s3-1", "1/5/2025"), ...rowsFor("s3-2", "1/5/2030")],
      ]);
      expect((await view(T, id)).cutoverDate).toBe("2025-12-31");
      expect((await h.as(T, () => svc.issues(id, {}))).items).toEqual([
        expect.objectContaining({ code: "AFTER_CUTOVER" }),
      ]);
      await expect(newBatch(T, "2026-01-31")).rejects.toMatchObject({
        response: expect.objectContaining({ code: API_ERROR_CODES.LEGACY_IMPORT_BATCH_STATE }),
      });
      await expect(newBatch(T, "2025-12-31")).resolves.toMatchObject({ cutoverDate: "2025-12-31" });
    });
  });

  describe("remove, tenant isolation and the issue CSV", () => {
    // R-2573: a removal is refused while ANY other live batch of the business holds a deferring issue, so each case
    // removes in a business of its own (the shared A carries the overlap batches of the C5 confirm case).
    let R: string;
    beforeEach(async () => {
      R = await h.tenant(`rm${Math.random().toString(36).slice(2, 8)}`);
    });

    it("a staged batch is removed: documents, issues and stored files go, the batch reads DISCARDED; again is a no-op", async () => {
      const id = await stageBatch(R, [rowsFor("rm-1")]);
      const keys = (await h.prisma.legacyImportFile.findMany({ where: { batchId: id } })).map(
        (f) => f.storageKey as string,
      );
      await expect(h.as(R, () => svc.remove(id))).resolves.toEqual({ id, status: "DISCARDED" });
      expect(
        await h.count(
          `SELECT count(*)::int AS n FROM "LegacySalesDocument" WHERE "batchId" = $1`,
          id,
        ),
      ).toBe(0);
      expect(deleted).toEqual(expect.arrayContaining(keys));
      await expect(h.as(R, () => svc.remove(id))).resolves.toEqual({ id, status: "DISCARDED" });
    });

    /** A posted-ref (what the poster writes) for the batch's first document. */
    async function markPosted(tenant: string, batchId: string) {
      const d = await h.prisma.legacySalesDocument.findFirstOrThrow({ where: { batchId } });
      await h.as(tenant, () =>
        h.svc.tenantTransaction((tx: any) =>
          tx.importExternalRef.create({
            data: {
              entityType: "INVOICE",
              entityId: `acme-inv-${randomUUID()}`,
              externalSource: "opening-post",
              externalId: `${d.source}:${d.sourceKey}`,
            },
          }),
        ),
      );
      return `${d.source}:${d.sourceKey}`;
    }
    const docCount = (id: string) =>
      h.count(`SELECT count(*)::int AS n FROM "LegacySalesDocument" WHERE "batchId" = $1`, id);

    it("C4: a CONFIRMED batch is removed while nothing is posted", async () => {
      const id = await stageBatch(R, [rowsFor("rm-2")]);
      await h.as(R, () => svc.confirm(id));
      await expect(h.as(R, () => svc.remove(id))).resolves.toEqual({ id, status: "DISCARDED" });
      expect(await docCount(id)).toBe(0);
    });

    it("C4: once a posted-ref or a marked invoice exists the CONFIRMED batch is refused, whole", async () => {
      const viaRef = await stageBatch(R, [rowsFor("rm-4")]);
      await h.as(R, () => svc.confirm(viaRef));
      await markPosted(R, viaRef);
      await expect(h.as(R, () => svc.remove(viaRef))).rejects.toMatchObject({
        response: expect.objectContaining({ code: API_ERROR_CODES.LEGACY_IMPORT_BATCH_STATE }),
      });
      expect((await view(R, viaRef)).status).toBe("CONFIRMED");
      expect(await docCount(viaRef)).toBe(1);

      const viaInvoice = await stageBatch(R, [rowsFor("rm-5")]);
      await h.as(R, () => svc.confirm(viaInvoice));
      const d = await h.prisma.legacySalesDocument.findFirstOrThrow({
        where: { batchId: viaInvoice },
      });
      const uid = `acme-u-${randomUUID()}`;
      const cid = `acme-c-${randomUUID()}`;
      await h.as(R, () =>
        h.svc.tenantTransaction(async (tx: any) => {
          await tx.$executeRaw`INSERT INTO "User" (id, email, username, role, "tenantId", "updatedAt") VALUES (${uid}, ${uid + "@example.invalid"}, ${uid}, 'CUSTOMER', ${R}, now())`;
          await tx.$executeRaw`INSERT INTO "Customer" (id, "userId", "businessName", "contactName", "tenantId", "updatedAt") VALUES (${cid}, ${uid}, 'Acme Foods', 'Acme', ${R}, now())`;
          await tx.$executeRaw`INSERT INTO "Invoice" (id, "invoiceNumber", "customerId", "tenantId", subtotal, total, "updatedAt", "legacyDocumentId") VALUES (${cid + "i"}, ${cid + "i"}, ${cid}, ${R}, 10, 10, now(), ${`${d.source}:${d.sourceKey}`})`;
        }),
      );
      await expect(h.as(R, () => svc.remove(viaInvoice))).rejects.toMatchObject({
        response: expect.objectContaining({ code: API_ERROR_CODES.LEGACY_IMPORT_BATCH_STATE }),
      });
      expect(await docCount(viaInvoice)).toBe(1);
    });

    it("C5: removing A after C deduplicated against A is refused, naming C; removing C first frees A and loses nothing", async () => {
      const a = await stageBatch(R, [rowsFor("rm-6")]);
      const c = await stageBatch(R, [[...rowsFor("rm-6"), ...rowsFor("rm-7")]]);
      await h.as(R, () => svc.confirm(a));
      await h.as(R, () => svc.confirm(c));
      const refused = h.as(R, () => svc.remove(a));
      await expect(refused).rejects.toMatchObject({
        response: expect.objectContaining({
          code: API_ERROR_CODES.LEGACY_IMPORT_DOCUMENT_IN_OTHER_BATCH,
          batchId: c,
        }),
      });
      expect(await docCount(a)).toBe(1);
      await h.as(R, () => svc.remove(c));
      await expect(h.as(R, () => svc.remove(a))).resolves.toMatchObject({ status: "DISCARDED" });
    });

    it("a batch that is still parsing is not removed", async () => {
      const parsing = await newBatch(R);
      await upload(R, parsing.id, rowsFor("rm-3"));
      await h.as(R, () => svc.start(parsing.id));
      await expect(h.as(R, () => svc.remove(parsing.id))).rejects.toMatchObject({
        response: expect.objectContaining({ code: API_ERROR_CODES.LEGACY_IMPORT_BATCH_STATE }),
      });
      // a lost job (stale for 30 minutes) no longer traps the batch
      await h.as(R, () =>
        h.svc.tenantTransaction(
          (tx: any) =>
            tx.$executeRaw`UPDATE "LegacyImportBatch" SET "updatedAt" = now() - interval '2 hours' WHERE id = ${parsing.id}`,
        ),
      );
      await expect(h.as(R, () => svc.remove(parsing.id))).resolves.toMatchObject({
        status: "DISCARDED",
      });
    });

    it("another business's batch id is a plain 404 on every route", async () => {
      const b = await newBatch(A);
      const calls: Array<() => Promise<unknown>> = [
        () => svc.view(b.id),
        () => svc.start(b.id, "MDY"),
        () => svc.confirm(b.id),
        () => svc.remove(b.id),
        () => svc.issues(b.id, {}),
        // the CSV is a generator: the 404 comes on its first pull
        async () => {
          for await (const line of svc.issueCsv(b.id)) void line;
        },
        () => svc.addFile(b.id, { path: "x", originalname: "x.csv", size: 1 }),
      ];
      for (const call of calls) {
        // eslint-disable-next-line no-await-in-loop
        const err = await h.as(B, call).catch((e) => e);
        expect(err).toBeInstanceOf(NotFoundException);
        expect(codeOf(err)).toBe(API_ERROR_CODES.LEGACY_IMPORT_BATCH_NOT_FOUND);
      }
    });

    it("the issue CSV lists every issue; a formula-led file name and customer are neutralised in their own cells", async () => {
      const b = await newBatch(A);
      // the FILE NAME is the cell a spreadsheet would run: it leads with = and carries a quote
      await upload(
        A,
        b.id,
        [
          acmeRow("csv-1", "Acme Foods", "1/5/2025", "Widget", "2", "5.00", "10.00"),
          acmeRow("csv-1", "=cmd|' /C calc'!A0", "1/5/2025", "Gadget", "1", "1.00", "1.00"),
        ],
        '=HYPERLINK("x").csv',
      );
      await h.as(A, () => svc.start(b.id, "MDY"));
      await h.as(A, () => runner.run(queued[queued.length - 1]!));
      const lines: string[] = [];
      await h.as(A, async () => {
        for await (const l of svc.issueCsv(b.id)) lines.push(l);
      });
      expect(lines[0]).toBe("File,Line,Record,Severity,Code,Document,Message\r\n");
      expect(lines.length).toBeGreaterThan(1);
      // the File cell reads '=HYPERLINK("x").csv (apostrophe first), quoted because it holds a quote
      const fileCell = `"'=HYPERLINK(""x"").csv",`;
      for (const l of lines.slice(1)) expect(l.startsWith(fileCell)).toBe(true);
      expect(lines.join("")).not.toMatch(/(^|,)=/);
    });
  });
});
