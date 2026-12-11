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

/**
 * W-1437 staff wording: every refusal a person reads from the batch routes says what is wrong and what to do next. Text
 * only: the code and the 409 or 400 never change. Synthetic `acme` data.
 */
describe("W-1437 staff wording of the batch refusals", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "w1437-wording-"));
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  type Setup = {
    status?: string;
    updatedAt?: Date;
    touch?: number;
    holder?: boolean;
    files?: number;
    openingFiles?: number;
    stored?: number;
    bound?: boolean;
    posted?: boolean;
  };
  function make(o: Setup = {}) {
    const batch = {
      id: "b-1",
      status: o.status ?? "UPLOADED",
      updatedAt: o.updatedAt ?? new Date(),
    };
    const doc = {
      id: "d-1",
      source: "QUICKBOOKS",
      sourceKey: "k-1",
      sourceTxnSpace: null,
      sourceTxnId: null,
    };
    const pages = () => {
      let served = false;
      return jest.fn(async () => {
        if (served) return [];
        served = true;
        return [doc];
      });
    };
    const tx = {
      $executeRaw: jest.fn(async () => 0),
      legacyImportBatch: { updateMany: jest.fn(async () => ({ count: o.touch ?? 1 })) },
      legacyImportFile: {
        findFirst: jest.fn(async () => (o.holder ? { batchId: "b-2" } : null)),
        count: jest.fn(async () => o.files ?? 0),
        create: jest.fn(async () => ({})),
      },
      legacySalesDocument: { findMany: pages() },
      invoice: { count: jest.fn(async () => (o.posted ? 1 : 0)) },
      advancePayment: { count: jest.fn(async () => 0) },
      importExternalRef: { count: jest.fn(async () => 0) },
    };
    const scoped = {
      legacyImportBatch: { findFirst: jest.fn(async () => batch) },
      legacyImportFile: { count: jest.fn(async () => o.openingFiles ?? 0) },
      legacySalesDocument: { count: jest.fn(async () => o.stored ?? 1), findMany: pages() },
      importExternalRef: { findFirst: jest.fn(async () => (o.bound ? { id: "r-1" } : null)) },
    };
    const prisma = {
      getTenantId: () => "t-a",
      forTenant: () => scoped,
      tenantTransaction: jest.fn(async (fn: any) => fn(tx)),
    };
    const storage = { uploadFromFile: jest.fn(async () => "k"), delete: jest.fn() };
    return new LegacyBatchService(prisma as any, storage as any, {} as any);
  }
  const upload = async () => {
    const path = join(dir, `${Math.random().toString(16).slice(2)}.csv`);
    await writeFile(path, "a,b\r\n1,2\r\n");
    return { path, originalname: "acme-sales.csv", size: 11 };
  };
  const says = (message: string) => ({ response: expect.objectContaining({ message }) });

  it("adding a file to a started import says to start a new one", async () => {
    const svc = make({ status: "PARSING" });
    await expect(svc.addFile("b-1", await upload())).rejects.toMatchObject(
      says("This import has started. To add files, start a new import."),
    );
  });

  it("a start that wins the race says the same thing", async () => {
    const svc = make({ touch: 0 });
    await expect(svc.addFile("b-1", await upload())).rejects.toMatchObject(
      says("This import has started. To add files, start a new import."),
    );
  });

  it("an empty upload says so and what to do", async () => {
    const svc = make();
    await expect(svc.addFile("b-1", { ...(await upload()), size: 0 })).rejects.toMatchObject(
      says("This file is empty. Export the report again and upload it."),
    );
  });

  it("a file already in another import points at that import", async () => {
    const svc = make({ holder: true });
    await expect(svc.addFile("b-1", await upload())).rejects.toMatchObject(
      says("You've already uploaded this file. Open that import instead."),
    );
  });

  it("the 21st file says to start a new import for the rest", async () => {
    const svc = make({ files: 20 });
    await expect(svc.addFile("b-1", await upload())).rejects.toMatchObject(
      says("An import can hold up to 20 files. Start a new import for the rest."),
    );
  });

  it("confirming an import that is not staged says it is not ready", async () => {
    const svc = make({ status: "PARSING" });
    await expect(svc.confirm("b-1")).rejects.toMatchObject(
      says("This import isn't ready to confirm yet."),
    );
  });

  it("confirming an opening-balances import points at the Balances step", async () => {
    const svc = make({ status: "STAGED", openingFiles: 1 });
    await expect(svc.confirm("b-1")).rejects.toMatchObject(
      says("Opening balances are posted from the Balances step, not here."),
    );
  });

  it("confirming an import with nothing stored says nothing can be brought in", async () => {
    const svc = make({ status: "STAGED", stored: 0 });
    await expect(svc.confirm("b-1")).rejects.toMatchObject(
      says("Nothing in this import can be brought in. Check the held items."),
    );
  });

  it("confirming invoices that were imported before says to remove them and upload again", async () => {
    const svc = make({ status: "STAGED", bound: true });
    await expect(svc.confirm("b-1")).rejects.toMatchObject(
      says(
        "Some of these invoices were imported before, so this import can't be confirmed. Remove them from the file and upload it again.",
      ),
    );
  });

  it("removing an import that is already in the books says so plainly", async () => {
    const svc = make({ status: "STAGED", posted: true });
    await expect(svc.remove("b-1")).rejects.toMatchObject(
      says("Some of this import is already in your books, so it can't be removed."),
    );
  });

  it("the refusals keep their codes", async () => {
    const svc = make({ status: "PARSING" });
    await expect(svc.confirm("b-1")).rejects.toMatchObject({
      response: expect.objectContaining({ code: API_ERROR_CODES.LEGACY_IMPORT_BATCH_STATE }),
    });
  });
});
