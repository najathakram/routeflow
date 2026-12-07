import { Readable } from "stream";
import { StageRunner } from "./stage-runner";
import { hashJobToken } from "./stage-job";
import { STAGE_ISSUE_CODES } from "./stage-types";
import { acmeRow } from "../testing/stage-fixtures";
import { SAMPLE_HEADERS, csvCell } from "../testing/synthetic-sales-file";

/**
 * SA-1343 (f): QuickBooks Desktop exports are often in the Windows code page. On INVALID_UTF8 the job re-reads the stored
 * file ONCE as windows-1252 and records a FILE_ENCODING warning; a file with NUL bytes (UTF-16 or binary) is refused,
 * because windows-1252 decodes any byte and would turn it into garbage; a UTF-8 file is read once.
 */
const CP1252: Record<string, number> = {
  "\u2019": 0x92,
  "\u2018": 0x91,
  "\u201c": 0x93,
  "\u201d": 0x94,
};
const cp1252 = (text: string): Buffer =>
  Buffer.from([...text].map((c) => CP1252[c] ?? c.charCodeAt(0)));
const csvText = (rows: string[][]) =>
  [SAMPLE_HEADERS.map(csvCell).join(","), ...rows.map((r) => r.map(csvCell).join(","))].join(
    "\r\n",
  ) + "\r\n";
const rows = [acmeRow("enc-1", "Café Acme’s", "1/5/2025", "Widget", "2", "5.00", "10.00")];

function harness(bytes: Buffer) {
  const stageFile = jest.fn(async (input: any) => ({
    stored: input.documents.length,
    lines: 1,
    duplicates: 0,
    held: 0,
    matched: 0,
  }));
  const downloadStream = jest.fn(async () => Readable.from([bytes]));
  const token = "tok";
  const batch = {
    id: "b-1",
    status: "PARSING",
    jobTokenHash: hashJobToken(token),
    cutoverDate: null,
  };
  const tx = {
    legacyImportFile: { updateMany: jest.fn(async () => ({ count: 1 })) },
    legacyImportBatch: { updateMany: jest.fn(async () => ({ count: 1 })) },
    legacySalesDocument: { deleteMany: jest.fn(async () => ({ count: 0 })) },
  };
  const prisma = {
    getTenantId: () => "t-a",
    forTenant: () => ({
      legacyImportBatch: { findFirst: async () => batch },
      legacyImportFile: { findMany: async () => [{ id: "f-1", storageKey: "k-1" }] },
    }),
    tenantTransaction: jest.fn(async (fn: any) => fn(tx)),
  };
  const runner = new StageRunner(prisma as any, { downloadStream } as any, { stageFile } as any);
  return {
    run: () => runner.run({ tenantId: "t-a", batchId: "b-1", token }),
    stageFile,
    downloadStream,
    tx,
  };
}

describe("SA-1343 (f): file encodings in the staging job", () => {
  it("a windows-1252 file with e-acute and a right quote stages correctly, read once more, with a FILE_ENCODING warning", async () => {
    const h = harness(cp1252(csvText(rows)));
    const totals = await h.run();
    expect(totals.failedFiles).toBe(0);
    expect(h.downloadStream).toHaveBeenCalledTimes(2);
    const input = h.stageFile.mock.calls[0]![0] as any;
    expect(input.documents).toHaveLength(1);
    expect(input.documents[0].customerKey).toBe("Café Acme’s");
    expect(input.issues).toContainEqual(
      expect.objectContaining({ severity: "WARNING", code: STAGE_ISSUE_CODES.FILE_ENCODING }),
    );
    expect(input.issues.some((i: any) => i.code === STAGE_ISSUE_CODES.FILE_REFUSED)).toBe(false);
  });

  it("a UTF-16 file (with a BOM) is refused as a whole and never staged as garbage", async () => {
    const h = harness(
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(csvText(rows), "utf16le")]),
    );
    const totals = await h.run();
    expect(totals.failedFiles).toBe(1);
    const calls = h.stageFile.mock.calls.map((c) => c[0] as any);
    expect(calls).toHaveLength(1);
    expect(calls[0].documents).toEqual([]);
    expect(calls[0].issues).toEqual([
      expect.objectContaining({
        code: STAGE_ISSUE_CODES.FILE_REFUSED,
        message: expect.stringContaining("NUL"),
      }),
    ]);
    expect(h.downloadStream).toHaveBeenCalledTimes(1);
  });

  it("a UTF-16 file without a BOM (valid UTF-8 bytes with NULs) is refused too", async () => {
    const h = harness(Buffer.from(csvText(rows), "utf16le"));
    const totals = await h.run();
    expect(totals.failedFiles).toBe(1);
    const calls = h.stageFile.mock.calls.map((c) => c[0] as any);
    expect(calls[0].documents).toEqual([]);
    expect(calls[0].issues[0]).toMatchObject({ code: STAGE_ISSUE_CODES.FILE_REFUSED });
    expect(calls[0].issues[0].message).toContain("NUL");
  });

  it("a NUL byte after the first bad byte of a windows-1252 file is still refused (the re-read checks the whole file)", async () => {
    const bytes = Buffer.concat([cp1252(csvText(rows)), Buffer.from([0x00])]);
    const h = harness(bytes);
    expect((await h.run()).failedFiles).toBe(1);
    expect((h.stageFile.mock.calls[0]![0] as any).documents).toEqual([]);
  });

  it("a UTF-8 file is read once, with no encoding warning", async () => {
    const h = harness(Buffer.from(csvText(rows), "utf8"));
    expect((await h.run()).failedFiles).toBe(0);
    expect(h.downloadStream).toHaveBeenCalledTimes(1);
    const input = h.stageFile.mock.calls[0]![0] as any;
    expect(input.documents[0].customerKey).toBe("Café Acme’s");
    expect(input.issues.some((i: any) => i.code === STAGE_ISSUE_CODES.FILE_ENCODING)).toBe(false);
  });
});

describe("W-1437 PR-1 (B1577): one stray byte in a UTF-8 file", () => {
  const dash = "—";
  const head = SAMPLE_HEADERS.map(csvCell).join(",") + "\r\n";
  const body = (customer: Buffer) =>
    Buffer.concat([
      Buffer.from(head, "utf8"),
      Buffer.from('enc-2,"', "utf8"),
      customer,
      Buffer.from(`",1/5/2025,"Widget ${dash} large",Acme Widget,2,5.00,10.00,\r\n`, "utf8"),
    ]);
  const withByte = (b: number) =>
    body(Buffer.concat([Buffer.from("Acme"), Buffer.from([b]), Buffer.from("Foods")]));

  it("one stray 0xA0 in a UTF-8 body is repaired per byte", async () => {
    const h = harness(withByte(0xa0));
    expect((await h.run()).failedFiles).toBe(0);
    const input = h.stageFile.mock.calls[0]![0] as any;
    expect(input.documents[0].customerKey).toBe("Acme Foods");
    expect(JSON.stringify(input.documents)).toContain(dash);
    expect(input.issues.some((i: any) => i.code === STAGE_ISSUE_CODES.FILE_ENCODING)).toBe(false);
    expect(input.issues.filter((i: any) => i.code === "STRAY_BYTE_REPAIRED")).toEqual([
      expect.objectContaining({ severity: "WARNING", physicalLine: 2 }),
    ]);
  });

  it("any other stray byte in a UTF-8 multibyte file refuses, naming the line", async () => {
    const h = harness(withByte(0xe9));
    expect((await h.run()).failedFiles).toBe(1);
    const calls = h.stageFile.mock.calls.map((c) => c[0] as any);
    expect(calls[0].documents).toEqual([]);
    expect(calls[0].issues[0]).toMatchObject({
      code: STAGE_ISSUE_CODES.FILE_REFUSED,
      physicalLine: 2,
    });
  });
});

describe("W-1437 PR-1 review round: the UTF-8 or Windows-1252 call is made on evidence", () => {
  const dash = "\u2014";
  const head = Buffer.from(SAMPLE_HEADERS.map(csvCell).join(",") + "\r\n", "utf8");
  const row = (id: string, customer: Buffer | number[], item = "Widget") =>
    Buffer.concat([
      Buffer.from(`${id},"`),
      Buffer.from(customer),
      Buffer.from(`",1/5/2025,"${item}",Acme Widget,2,5.00,10.00,\r\n`),
    ]);
  const file = (...rows: Buffer[]) => Buffer.concat([head, ...rows]);
  const asc = (s: string) => [...s].map((c) => c.charCodeAt(0));
  const issueCodes = (input: any) => input.issues.map((i: any) => i.code);

  it("a Windows-1252 file with one accidental UTF-8 pair and a stray 0xA0 stays Windows-1252", async () => {
    // C9 92 is E-acute + right quote in Windows-1252 and also a valid 2-byte UTF-8 pair
    const h = harness(
      file(
        row("w-1", [...asc("ACM"), 0xc9, 0x92, ...asc("S FOODS")]),
        row("w-2", [...asc("Acme"), 0xa0, ...asc("Foods")]),
      ),
    );
    expect((await h.run()).failedFiles).toBe(0);
    const input = h.stageFile.mock.calls[0]![0] as any;
    expect(input.documents.map((d: any) => d.customerKey)).toEqual([
      "ACM\u00c9\u2019S FOODS",
      "Acme\u00a0Foods",
    ]);
    expect(issueCodes(input)).toContain(STAGE_ISSUE_CODES.FILE_ENCODING);
    expect(issueCodes(input)).not.toContain("STRAY_BYTE_REPAIRED");
  });

  it("a Windows-1252 file with e-acute and an accidental pair reads with the warning, never a refusal", async () => {
    const h = harness(
      file(
        row("w-1", [...asc("Caf"), 0xe9, ...asc(" Acme")]),
        row("w-2", [...asc("JOS"), 0xc9, 0x92, ...asc("S")]),
      ),
    );
    expect((await h.run()).failedFiles).toBe(0);
    const input = h.stageFile.mock.calls[0]![0] as any;
    expect(input.documents.map((d: any) => d.customerKey)).toEqual([
      "Caf\u00e9 Acme",
      "JOS\u00c9\u2019S",
    ]);
    expect(issueCodes(input)).toContain(STAGE_ISSUE_CODES.FILE_ENCODING);
  });

  it("an ASCII-only UTF-16 file without a BOM is refused with the NUL message", async () => {
    const h = harness(Buffer.from("a,b\r\n1,2\r\n", "utf16le"));
    expect((await h.run()).failedFiles).toBe(1);
    const call = h.stageFile.mock.calls[0]![0] as any;
    expect(call.issues[0].message).toContain("NUL");
  });

  it("a genuine UTF-8 file with a stray 0xA0 on a later line names that line (CRLF, quoted CRLF field)", async () => {
    const h = harness(
      file(
        row("u-1", asc("Acme Foods"), `Widget ${dash} large`),
        row("u-2", asc("Acme\r\nMarket"), `Widget ${dash} large`),
        row("u-3", [...asc("Acme"), 0xa0, ...asc("Bakery")], `Widget ${dash} large`),
      ),
    );
    expect((await h.run()).failedFiles).toBe(0);
    const input = h.stageFile.mock.calls[0]![0] as any;
    expect(input.issues.filter((i: any) => i.code === "STRAY_BYTE_REPAIRED")).toEqual([
      expect.objectContaining({ physicalLine: 5 }),
    ]);
  });

  it("a valid C2 A0 and a valid E2 80 A0 are left alone; only the stray byte is repaired", async () => {
    const h = harness(
      file(
        row("u-1", [...asc("Acme"), 0xc2, 0xa0, ...asc("One")], `Widget ${dash} large`),
        row("u-2", [...asc("Acme"), 0xe2, 0x80, 0xa0, ...asc("Two")], `Widget ${dash} large`),
        row("u-3", [...asc("Acme"), 0xa0, ...asc("Three")], `Widget ${dash} large`),
      ),
    );
    expect((await h.run()).failedFiles).toBe(0);
    const input = h.stageFile.mock.calls[0]![0] as any;
    expect(input.documents.map((d: any) => d.customerKey)).toEqual([
      "Acme\u00a0One",
      "Acme\u2020Two",
      "Acme\u00a0Three",
    ]);
    expect(input.issues.filter((i: any) => i.code === "STRAY_BYTE_REPAIRED")).toHaveLength(1);
  });

  it("an overlong or surrogate sequence in a genuine UTF-8 file refuses, naming the line", async () => {
    const h = harness(
      file(
        row("u-1", asc("Acme Foods"), `Widget ${dash} ${dash} ${dash}`),
        row("u-2", [...asc("Acme"), 0xed, 0xa0, 0x80], `Widget ${dash} ${dash} ${dash}`),
      ),
    );
    expect((await h.run()).failedFiles).toBe(1);
    const call = h.stageFile.mock.calls[0]![0] as any;
    expect(call.issues[0]).toMatchObject({ code: STAGE_ISSUE_CODES.FILE_REFUSED, physicalLine: 3 });
  });
});
