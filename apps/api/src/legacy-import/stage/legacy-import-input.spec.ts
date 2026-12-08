import { mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { ConflictException } from "@nestjs/common";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import { LegacyBatchService } from "./legacy-batch.service";
import { CreateLegacyBatchDto, StartLegacyBatchDto } from "./legacy-import.controller";

/**
 * R-403 / R-402 m2: what the batch routes accept.
 *  - cutoverDate must be a REAL calendar day (2025-02-30 and 2025-13-45 are 400s, not a 500 from the database);
 *  - an uploaded file's name is stored without control characters (a NUL cannot be stored in a Postgres text column and
 *    turned the upload into a 500);
 *  - adding a file takes the batch row (a conditional touch on status UPLOADED), so a start that commits first is seen.
 */
describe("cutoverDate is a real calendar day", () => {
  const errorsFor = async (cutoverDate: unknown) =>
    validate(plainToInstance(CreateLegacyBatchDto, { cutoverDate }));

  it.each(["2025-02-30", "2025-13-45", "2025-00-10", "2025-04-31", "2023-02-29"])(
    "%s is refused",
    async (d) => {
      expect((await errorsFor(d)).length).toBeGreaterThan(0);
    },
  );

  it.each(["2025-02-28", "2024-02-29", "2025-12-31"])("%s is accepted", async (d) => {
    expect(await errorsFor(d)).toEqual([]);
  });

  it("an absent cutover date is accepted (it is optional)", async () => {
    expect(await errorsFor(undefined)).toEqual([]);
  });
});

describe("start accepts only an allow-listed dateOrder", () => {
  const errorsFor = async (dateOrder: unknown) =>
    validate(plainToInstance(StartLegacyBatchDto, { dateOrder }));

  it.each(["MDY", "DMY", undefined])("%s is accepted", async (d) => {
    expect(await errorsFor(d)).toEqual([]);
  });

  it.each(["mdy", "YMD", "", 5, "MDY; drop"])("%p is refused", async (d) => {
    expect((await errorsFor(d)).length).toBeGreaterThan(0);
  });
});

describe("addFile input handling", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "a3-input-"));
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  function harness(touchCount = 1) {
    const created: any[] = [];
    const touch = jest.fn(async () => ({ count: touchCount }));
    const tx = {
      $executeRaw: jest.fn(async () => 0),
      legacyImportBatch: {
        updateMany: touch,
        findFirst: jest.fn(async () => ({ status: touchCount === 1 ? "UPLOADED" : "PARSING" })),
      },
      legacyImportFile: {
        findFirst: jest.fn(async () => null),
        count: jest.fn(async () => 0),
        create: jest.fn(async (a: any) => void created.push(a.data)),
      },
    };
    const prisma = {
      getTenantId: () => "t-a",
      forTenant: () => ({
        legacyImportBatch: { findFirst: async () => ({ id: "b-1", status: "UPLOADED" }) },
      }),
      tenantTransaction: jest.fn(async (fn: any) => fn(tx)),
    };
    const storage = { uploadFromFile: jest.fn(async () => "k"), delete: jest.fn() };
    const svc = new LegacyBatchService(prisma as any, storage as any, {} as any);
    return { svc, created, touch, storage, tx };
  }
  const file = async (name: string) => {
    const path = join(dir, `${Math.random().toString(16).slice(2)}.csv`);
    await writeFile(path, "a,b\r\n1,2\r\n");
    return { path, originalname: name, size: 11 };
  };

  it("control characters (NUL, CR, LF, tab, DEL) are stripped from the stored file name", async () => {
    const h = harness();
    await h.svc.addFile("b-1", await file("ac\u0000me\r\n-sales\t.csv\u007f"));
    expect(h.created).toHaveLength(1);
    expect(h.created[0].fileName).toBe("acme-sales.csv");
  });

  it("a name that is only control characters falls back to a plain name", async () => {
    const h = harness();
    await h.svc.addFile("b-1", await file("\u0000\u0001\u001f"));
    expect(h.created[0].fileName).toBe("file.csv");
  });

  it("the batch row is taken by a conditional touch on UPLOADED inside the transaction", async () => {
    const h = harness();
    await h.svc.addFile("b-1", await file("acme.csv"));
    expect(h.touch).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "b-1", status: "UPLOADED" } }),
    );
  });

  it("when the touch matches nothing (the batch was started meanwhile) no file row is written and the stored object is never uploaded", async () => {
    const h = harness(0);
    const attempt = h.svc.addFile("b-1", await file("acme.csv"));
    await expect(attempt).rejects.toBeInstanceOf(ConflictException);
    await expect(attempt).rejects.toMatchObject({
      response: expect.objectContaining({ code: API_ERROR_CODES.LEGACY_IMPORT_BATCH_STATE }),
    });
    expect(h.created).toEqual([]);
    expect(h.storage.uploadFromFile).not.toHaveBeenCalled();
  });
});
