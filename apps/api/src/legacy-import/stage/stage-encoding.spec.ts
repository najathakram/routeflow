import { Logger } from "@nestjs/common";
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
const rows = [acmeRow("enc-1", "Café Acme’s", "1/15/2025", "Widget", "2", "5.00", "10.00")];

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
    legacySalesDocument: {
      deleteMany: jest.fn(async () => ({ count: 0 })),
      updateMany: jest.fn(async () => ({ count: 0 })),
      findMany: jest.fn(async () => []),
    },
    legacySalesLine: {
      findMany: jest.fn(async () => []),
      deleteMany: jest.fn(async () => ({ count: 0 })),
    },
    $executeRaw: jest.fn(async () => 0),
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
        message: `We can't read this file. Save it as CSV from your accounting software, then upload it again.`,
      }),
    ]);
    expect(h.downloadStream).toHaveBeenCalledTimes(1);
  });

  it("a refused file logs the parser code and the batch id, and staff never see the code (W-1938)", async () => {
    const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    try {
      const h = harness(Buffer.from(csvText(rows), "utf16le"));
      await h.run();
      const logged = warn.mock.calls.map((c) => String(c[0]));
      expect(logged.some((m) => m.includes("INVALID_UTF8") && m.includes("b-1"))).toBe(true);
      expect(logged.join(" ")).not.toContain("Caf");
      const message = (h.stageFile.mock.calls[0]![0] as any).issues[0].message as string;
      expect(message).not.toContain("INVALID_UTF8");
    } finally {
      warn.mockRestore();
    }
  });

  it("a UTF-16 file without a BOM (valid UTF-8 bytes with NULs) is refused too", async () => {
    const h = harness(Buffer.from(csvText(rows), "utf16le"));
    const totals = await h.run();
    expect(totals.failedFiles).toBe(1);
    const calls = h.stageFile.mock.calls.map((c) => c[0] as any);
    expect(calls[0].documents).toEqual([]);
    expect(calls[0].issues[0]).toMatchObject({ code: STAGE_ISSUE_CODES.FILE_REFUSED });
    expect(calls[0].issues[0].message).toBe(
      "We can't read this file. Save it as CSV from your accounting software, then upload it again.",
    );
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

describe("W-1437 PR-1: one named rule for UTF-8 versus Windows-1252, nothing guessed silently", () => {
  const dash = "—";
  const BOM = [0xef, 0xbb, 0xbf];
  const head = Buffer.from(SAMPLE_HEADERS.map(csvCell).join(",") + "\r\n", "utf8");
  const row = (id: string, customer: Buffer | number[], item: Buffer | number[] = asc("Widget")) =>
    Buffer.concat([
      Buffer.from(`${id},"`),
      Buffer.from(customer),
      Buffer.from(`",1/15/2025,"`),
      Buffer.from(item),
      Buffer.from(`",Acme Widget,2,5.00,10.00,\r\n`),
    ]);
  const file = (...rows: Buffer[]) => Buffer.concat([head, ...rows]);
  const withBom = (b: Buffer) => Buffer.concat([Buffer.from(BOM), b]);
  const u = (s: string) => [...Buffer.from(s, "utf8")];
  function asc(s: string): number[] {
    return [...s].map((c) => c.charCodeAt(0));
  }
  const codes = (input: any) => input.issues.map((i: any) => i.code);
  const check = (input: any) => input.issues.find((i: any) => i.code === "ENCODING_CHECK");
  const keys = (input: any) => input.documents.map((d: any) => d.customerKey);
  async function stage(bytes: Buffer) {
    const h = harness(bytes);
    const totals = await h.run();
    return { totals, input: h.stageFile.mock.calls[0]![0] as any };
  }

  it("1252 file, ACME E-acute and right quote on 3 rows plus a stray 0xA0: stays Windows-1252 and shows the check", async () => {
    const tacos = [...asc("ACM"), 0xc9, 0x92, ...asc("S TACOS")];
    const { totals, input } = await stage(
      file(
        row("w-1", tacos),
        row("w-2", tacos),
        row("w-3", tacos),
        row("w-4", [...asc("Acme"), 0xa0, ...asc("Foods")]),
      ),
    );
    expect(totals.failedFiles).toBe(0);
    expect(keys(input).slice(0, 3)).toEqual(Array(3).fill("ACMÉ’S TACOS"));
    expect(codes(input)).toContain(STAGE_ISSUE_CODES.FILE_ENCODING);
    expect(codes(input)).not.toContain("STRAY_BYTE_REPAIRED");
    expect(check(input).message).toContain("ACMÉ’S TACOS");
    expect(check(input).message).toContain("ACMɒS TACOS");
  });

  it("1252 item with an accidental 3-byte sequence plus a stray 0xA0 is not changed to a CJK character", async () => {
    const { input } = await stage(
      file(
        row("w-1", asc("Acme Foods"), [...asc("Pat"), 0xe9, 0x85, 0x94]),
        row("w-2", [...asc("Acme"), 0xa0, ...asc("Foods")]),
      ),
    );
    expect(JSON.stringify(input.documents)).toContain("Paté…”");
    expect(JSON.stringify(input.documents)).not.toContain("酔");
    expect(codes(input)).toContain("ENCODING_CHECK");
  });

  it("UTF-8 Cafe with one stray 0xA0 and no BOM reads as Windows-1252 and says both readings", async () => {
    const { totals, input } = await stage(
      file(row("u-1", u("Café Acme")), row("u-2", [...asc("Acme"), 0xa0, ...asc("Foods")])),
    );
    expect(totals.failedFiles).toBe(0);
    expect(codes(input)).toContain(STAGE_ISSUE_CODES.FILE_ENCODING);
    expect(check(input).physicalLine).toBe(2);
    expect(check(input).message).toContain("Café Acme");
    expect(check(input).message).toContain("CafÃ© Acme");
  });

  it("a UTF-8 BOM decides UTF-8: one stray 0xA0 is repaired per byte and named by line", async () => {
    const { input } = await stage(
      withBom(
        file(
          row("u-1", u("Café Acme"), u(`Widget ${dash} large`)),
          row("u-2", [...asc("Acme"), 0xa0, ...asc("Foods")]),
          row("u-3", [...asc("Acme"), 0xa0, ...asc("Bakery")]),
        ),
      ),
    );
    expect(keys(input)).toEqual(["Café Acme", "Acme Foods", "Acme Bakery"]);
    expect(codes(input)).not.toContain(STAGE_ISSUE_CODES.FILE_ENCODING);
    expect(codes(input)).not.toContain("ENCODING_CHECK");
    expect(
      input.issues
        .filter((i: any) => i.code === "STRAY_BYTE_REPAIRED")
        .map((i: any) => i.physicalLine),
    ).toEqual([3, 4]);
  });

  it("a Windows-1252 file with E-acute lines and accidental pairs is read, never refused", async () => {
    const tacos = [...asc("ACM"), 0xc9, 0x92, ...asc("S")];
    const { totals, input } = await stage(
      file(
        row("w-1", tacos),
        row("w-2", tacos),
        row("w-3", tacos),
        row("w-4", [...asc("Caf"), 0xe9, ...asc(" Acme")]),
      ),
    );
    expect(totals.failedFiles).toBe(0);
    expect(keys(input)).toEqual(["ACMÉ’S", "ACMÉ’S", "ACMÉ’S", "Café Acme"]);
    expect(codes(input)).toContain(STAGE_ISSUE_CODES.FILE_ENCODING);
    expect(codes(input)).toContain("ENCODING_CHECK");
  });

  it("another bad byte in a UTF-8 file never says fix line N: it reads as Windows-1252 with the warning", async () => {
    const { totals, input } = await stage(
      file(
        row("u-1", u("Acme Foods"), u(`Widget ${dash} large`)),
        row("u-2", [...asc("Ac"), 0xe9]),
      ),
    );
    expect(totals.failedFiles).toBe(0);
    expect(codes(input)).toContain(STAGE_ISSUE_CODES.FILE_ENCODING);
    expect(keys(input)).toEqual(["Acme Foods", "Acé"]);
    expect(check(input).physicalLine).toBe(2);
  });

  it("an ASCII-only UTF-16 file without a BOM is refused with the plain save-as-CSV message", async () => {
    const h = harness(Buffer.from("a,b\r\n1,2\r\n", "utf16le"));
    expect((await h.run()).failedFiles).toBe(1);
    expect((h.stageFile.mock.calls[0]![0] as any).issues[0].message).toContain(
      "Save it as CSV from your accounting software",
    );
  });

  it("with a BOM, line numbers are right past a quoted CRLF field and a valid C2 A0 / E2 80 A0 is left alone", async () => {
    const { input } = await stage(
      withBom(
        file(
          row("u-1", [...asc("Acme"), 0xc2, 0xa0, ...asc("One")]),
          row("u-2", [...asc("Acme"), 0xe2, 0x80, 0xa0, ...asc("Two")]),
          row("u-3", asc("Acme\r\nMarket")),
          row("u-4", [...asc("Acme"), 0xa0, ...asc("Three")]),
        ),
      ),
    );
    expect(keys(input).map((k: string) => k.split(/[\r\n]+/).join(" "))).toEqual([
      "Acme One",
      "Acme†Two",
      "Acme Market",
      "Acme Three",
    ]);
    expect(
      input.issues
        .filter((i: any) => i.code === "STRAY_BYTE_REPAIRED")
        .map((i: any) => i.physicalLine),
    ).toEqual([6]);
  });

  it("a Windows-1252 file with an accented capital before a no-break space never turns CAFE-acute into a CJK-like letter", async () => {
    const cafe = [...asc("CAF"), 0xc9, 0xa0, ...asc("ACME")];
    const { totals, input } = await stage(
      file(
        row("w-1", cafe),
        row("w-2", cafe),
        row("w-3", cafe),
        row("w-4", [...asc("Acme"), 0xa0, ...asc("Foods")]),
      ),
    );
    expect(totals.failedFiles).toBe(0);
    expect(keys(input).slice(0, 3)).toEqual(Array(3).fill("CAFÉ ACME"));
    expect(codes(input)).toContain(STAGE_ISSUE_CODES.FILE_ENCODING);
  });

  it("a Windows-1252 file with ten accented lines and three accidental pairs stages, never refuses", async () => {
    const accents = Array.from({ length: 10 }, (_, i) =>
      row(`a-${i}`, [...asc("Caf"), 0xe9, ...asc(` ${i}`)]),
    );
    const pairs = Array.from({ length: 3 }, (_, i) =>
      row(`p-${i}`, [...asc("ACM"), 0xc9, 0x92, ...asc(`S${i}`)]),
    );
    const { totals, input } = await stage(file(...accents, ...pairs));
    expect(totals.failedFiles).toBe(0);
    expect(keys(input)[0]).toBe("Café 0");
    expect(keys(input)[10]).toBe("ACMÉ’S0");
  });

  it("a UTF-8 file with one e-acute and one stray non-0xA0 byte reads as Windows-1252 with the warning", async () => {
    const { totals, input } = await stage(
      file(row("u-1", u("Café Acme")), row("u-2", [...asc("Acme"), 0x96, ...asc("Foods")])),
    );
    expect(totals.failedFiles).toBe(0);
    expect(codes(input)).toContain(STAGE_ISSUE_CODES.FILE_ENCODING);
    expect(codes(input)).not.toContain("STRAY_BYTE_REPAIRED");
    expect(keys(input)).toEqual(["CafÃ© Acme", "Acme–Foods"]);
    expect(check(input).physicalLine).toBe(2);
  });

  const BEST = "Café Acme’s “Best”";
  const bestUtf8 = () => u(BEST);
  const best1252 = () => [
    ...asc("Caf"),
    0xe9,
    0xa0,
    ...asc("Acme"),
    0x92,
    ...asc("s "),
    0x93,
    ...asc("Best"),
    0x94,
  ];

  it("round 4: a UTF-8 file with one stray 0x92 and no BOM names the lines instead of staging mojibake silently", async () => {
    const { input } = await stage(
      file(row("u-1", bestUtf8()), row("u-2", [...asc("Acme"), 0x92, ...asc("s")])),
    );
    expect(codes(input)).toContain(STAGE_ISSUE_CODES.FILE_ENCODING);
    expect(check(input).physicalLine).toBe(2);
    expect(check(input).message).toContain(BEST);
  });

  it("round 4: with a BOM the same file is UTF-8, the stray byte is repaired and its line named", async () => {
    const { input } = await stage(
      withBom(file(row("u-1", bestUtf8()), row("u-2", [...asc("Acme"), 0x92, ...asc("s")]))),
    );
    expect(keys(input)).toEqual([BEST, "Acme’s"]);
    expect(codes(input)).not.toContain(STAGE_ISSUE_CODES.FILE_ENCODING);
    expect(
      input.issues
        .filter((i: any) => i.code === "STRAY_BYTE_REPAIRED")
        .map((i: any) => i.physicalLine),
    ).toEqual([3]);
  });

  it("round 4: a mixed file (a UTF-8 row, then a 1252 row of the same name) names the UTF-8 line", async () => {
    const { input } = await stage(file(row("m-1", bestUtf8()), row("m-2", best1252())));
    expect(check(input).physicalLine).toBe(2);
    expect(keys(input)[1]).toBe(BEST);
  });

  it("round 4: a line longer than 2000 bytes still shows its difference", async () => {
    const long = row("l-1", asc("Acme"), [...asc("x".repeat(2100)), ...u(" Café")]);
    const { input } = await stage(file(long, row("l-2", [...asc("Acme"), 0xa0, ...asc("Foods")])));
    expect(check(input).physicalLine).toBe(2);
  });

  it("round 4: the check says how many lines differ in total, and shows 10", async () => {
    const rows = Array.from({ length: 12 }, (_, i) => row(`u-${i}`, u(`Café Acme ${i}`)));
    rows.push(row("u-x", [...asc("Acme"), 0xa0, ...asc("Foods")]));
    const { input } = await stage(file(...rows));
    expect(check(input).message).toContain("12 lines read differently; first 10 shown");
    expect((check(input).message.match(/line \d+:/g) ?? []).length).toBe(10);
  });

  it("round 4: three stray bytes on one line are one STRAY_BYTE_REPAIRED, and more than 10 lines are capped with a total", async () => {
    const three = row("s-1", [...asc("A"), 0xa0, ...asc("B"), 0xa0, ...asc("C"), 0xa0]);
    const one = await stage(withBom(file(row("s-0", u("Café")), three)));
    expect(codes(one.input).filter((c: string) => c === "STRAY_BYTE_REPAIRED")).toHaveLength(1);
    const many = Array.from({ length: 12 }, (_, i) =>
      row(`s-${i}`, [...asc("A"), 0xa0, ...asc("B")]),
    );
    const { input } = await stage(withBom(file(row("s-c", u("Café")), ...many)));
    const repaired = input.issues.filter((i: any) => i.code === "STRAY_BYTE_REPAIRED");
    expect(repaired).toHaveLength(11);
    expect(repaired[10].message).toContain("2 more lines");
  });

  it("round 4: the last line without a trailing newline is named by its own number", async () => {
    const last = row("e-3", u("Café Acme"));
    const noEol = last.subarray(0, last.length - 2);
    const { input } = await stage(
      file(row("e-1", asc("Acme")), row("e-2", [...asc("Acme"), 0xa0, ...asc("Foods")]), noEol),
    );
    expect(check(input).physicalLine).toBe(4);
  });

  it("round 4: valid UTF-8 holding a hidden control character (C2 92) is checked, not trusted", async () => {
    const rows = () => [
      row("c-1", asc("Acme")),
      row("c-2", [...asc("Acme"), 0xc2, 0x92, ...asc("s")]),
    ];
    const { input } = await stage(file(...rows()));
    expect(codes(input)).toContain(STAGE_ISSUE_CODES.FILE_ENCODING);
    expect(check(input).physicalLine).toBe(3);
    const bom = await stage(withBom(file(...rows())));
    expect(codes(bom.input)).not.toContain(STAGE_ISSUE_CODES.FILE_ENCODING);
    expect(check(bom.input).physicalLine).toBe(3);
  });

  it("round 5: valid UTF-8 plus one C1 control and no BOM counts and names ALL the lines that changed", async () => {
    const rows = Array.from({ length: 12 }, (_, i) => row(`u-${i}`, u(`Café Acme ${i}`)));
    rows.push(row("u-c", [...asc("Acm"), 0xc2, 0x92, ...asc("s")]));
    const { input } = await stage(file(...rows));
    expect(check(input).message).toContain("13 lines read differently; first 10 shown");
    expect(check(input).physicalLine).toBe(2);
    expect(check(input).message).not.toMatch(/[\r\n]/);
  });

  it("round 5: with a BOM, a C1 control and a stray byte on another line are both named", async () => {
    const { input } = await stage(
      withBom(
        file(
          row("b-1", [...asc("Acm"), 0xc2, 0x92, ...asc("s")]),
          row("b-2", [...asc("Acme"), 0xa0, ...asc("Foods")]),
        ),
      ),
    );
    expect(check(input).physicalLine).toBe(2);
    expect(
      input.issues
        .filter((i: any) => i.code === "STRAY_BYTE_REPAIRED")
        .map((i: any) => i.physicalLine),
    ).toEqual([3]);
  });

  it("round 5: Windows-1252 bytes 81/8D/8F/90/9D name their line, whatever else the file holds", async () => {
    const mixed = await stage(
      file(row("w-1", [...asc("Caf"), 0xe9, ...asc(" Acme")]), row("w-2", [...asc("Acme"), 0x81])),
    );
    expect(codes(mixed.input)).toContain(STAGE_ISSUE_CODES.FILE_ENCODING);
    expect(check(mixed.input).physicalLine).toBe(3);
    const bom = await stage(withBom(file(row("w-1", [...asc("Acme"), 0x9d, ...asc("s")]))));
    expect(check(bom.input).physicalLine).toBe(2);
    const plain = await stage(file(row("w-1", [...asc("Acme"), 0x8d, ...asc("s")])));
    expect(check(plain.input).physicalLine).toBe(2);
  });

  it("round 5: the control warning shows the control itself, not the first accent", async () => {
    const { input } = await stage(
      withBom(
        file(
          row("x-1", [
            ...u("Café "),
            ...asc("y".repeat(100)),
            ...asc(" Acm"),
            0xc2,
            0x92,
            ...asc("s"),
          ]),
        ),
      ),
    );
    expect(check(input).message).toContain("<U+0092>");
  });

  it("round 5: a Cafe line and a C1 control line without a BOM are both named, count 2", async () => {
    const { input } = await stage(
      file(row("a-1", u("Café Acme")), row("a-2", [...asc("Acme"), 0xc2, 0x92, ...asc("s")])),
    );
    expect(check(input).message).toContain("2 lines read differently");
    expect(check(input).message).toContain("line 2:");
    expect(check(input).message).toContain("line 3:");
  });

  it("round 5: 15 Cafe lines plus one C1 line without a BOM count 16 and name the first 10", async () => {
    const rows = Array.from({ length: 15 }, (_, i) => row(`a-${i}`, u(`Café ${i}`)));
    rows.push(row("a-c", [...asc("Acme"), 0xc2, 0x92, ...asc("s")]));
    const { input } = await stage(file(...rows));
    expect(check(input).message).toContain("16 lines read differently; first 10 shown");
    expect((check(input).message.match(/line \d+:/g) ?? []).length).toBe(10);
  });

  it("round 5: a quote inside an excerpt cannot be mistaken for the end of the excerpt", async () => {
    const { input } = await stage(file(row("q-1", u("Café")), row("q-2", [...asc("A"), 0xa0])));
    expect(check(input).message).toContain('\\"');
  });

  it("an ENCODING_CHECK lists at most 10 lines", async () => {
    const rows = Array.from({ length: 14 }, (_, i) =>
      row(`w-${i}`, [...asc("Acme"), 0xc9, 0x92, ...asc(String(i))]),
    );
    rows.push(row("w-x", [...asc("Acme"), 0xa0, ...asc("Foods")]));
    const { input } = await stage(file(...rows));
    expect((check(input).message.match(/line \d+/g) ?? []).length).toBe(10);
  });
});
