import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

// W-1609 (lead ruling 2026-12-01, K=8 accepted): apps/api check-types compiles src + specs as K programs, each
// holding every non-spec root plus one slice of the specs, run P at a time, and merges their diagnostics
// deduplicated. The probe (12-01) measured K=8 at <= 5,359 MB per chunk against 12,536 MB for one program, with
// the same 550 diagnostics. These cases drive the real ESM module (and a real, tiny TypeScript program) through a
// `node --input-type=module` child, as check-types-ratchet-script.spec.ts does.

const API_DIR = path.resolve(__dirname, "../..");
const CHUNKS = pathToFileURL(path.join(API_DIR, "scripts/lib/check-types-chunks.mjs")).href;
const WORKER = path.join(API_DIR, "scripts/lib/check-types-worker.mjs");

function chunks(body: string): unknown {
  const res = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", `import * as m from "${CHUNKS}";\n${body}`],
    {
      encoding: "utf8",
      env: (({ CHECK_TYPES_CHUNKS: _c, CHECK_TYPES_PARALLEL: _p, ...rest }) => rest)(process.env),
    },
  );
  if (res.status !== 0 || !res.stdout.trim()) {
    throw new Error(`chunks shim failed (${res.status}):\n${res.stdout}\n${res.stderr}`);
  }
  return JSON.parse(res.stdout.trim().split("\n").pop() as string);
}

type Diag = { file: string | null; line: number; column: number; code: number; message: string };
const key = (d: Diag) => `${d.file}|${d.line}|${d.column}|${d.code}`;

describe("check-types chunks (W-1609)", () => {
  it("every chunk holds every non-spec root; each spec lands in exactly one chunk; K=1 is the whole list", () => {
    const files = [
      "src/a.ts",
      "src/b.ts",
      ...Array.from({ length: 10 }, (_, i) => `src/s${i}.spec.ts`),
    ];
    const r = chunks(`
      const files = ${JSON.stringify(files)};
      console.log(JSON.stringify({
        k4: [1, 2, 3, 4].map((k) => m.chunkRoots(files, k, 4)),
        k1: m.chunkRoots(files, 1, 1),
      }));
    `) as { k4: string[][]; k1: string[] };
    for (const c of r.k4)
      expect(c.filter((f) => !f.endsWith(".spec.ts"))).toEqual(["src/a.ts", "src/b.ts"]);
    const specs = r.k4.flatMap((c) => c.filter((f) => f.endsWith(".spec.ts")));
    expect(specs.slice().sort()).toEqual(files.filter((f) => f.endsWith(".spec.ts")).sort());
    expect(new Set(specs).size).toBe(specs.length);
    expect(r.k1).toEqual(files);
  });

  it("chunk count and parallelism: 8 and 2 by default; env wins when it is a whole number in range", () => {
    const r = chunks(`
      console.log(JSON.stringify([
        m.chooseChunks({}),
        m.chooseChunks({ CHECK_TYPES_CHUNKS: "1", CHECK_TYPES_PARALLEL: "1" }),
        m.chooseChunks({ CHECK_TYPES_CHUNKS: "abc", CHECK_TYPES_PARALLEL: "-3" }),
        m.chooseChunks({ CHECK_TYPES_CHUNKS: "4", CHECK_TYPES_PARALLEL: "9" }),
      ]));
    `);
    expect(r).toEqual([
      { chunks: 8, parallel: 2 },
      { chunks: 1, parallel: 1 },
      { chunks: 8, parallel: 2 },
      { chunks: 4, parallel: 4 },
    ]);
  });

  it("a chunk's heap ceiling is at most 8192 MB; one program (K=1) keeps the full heap", () => {
    const r = chunks(`
      console.log(JSON.stringify([m.chunkHeapMb(12288, 8), m.chunkHeapMb(6144, 8), m.chunkHeapMb(12288, 1)]));
    `);
    expect(r).toEqual([8192, 6144, 12288]);
  });

  it("merge: a diagnostic every chunk reports counts ONCE, even when its message prints differently", () => {
    // 12-01, the real program: the same error printed its union's members in another order in one chunk.
    const r = chunks(`
      const at = { file: "src/b.ts", line: 1, column: 7, code: 2322 };
      const a = { files: 5, diagnostics: [{ ...at, message: "A | B" }], nocheck: [] };
      const b = { files: 5, diagnostics: [{ ...at, message: "B | A" }], nocheck: [] };
      console.log(JSON.stringify(m.mergeChunkResults([a, b])));
    `) as { diagnostics: Diag[] };
    expect(r.diagnostics).toHaveLength(1);
  });

  it("merge: another code or column on the same line counts; two at one position in ONE chunk stay two", () => {
    const src = { file: "src/b.ts", line: 1, column: 1, code: 2322, message: "x" };
    const r = chunks(`
      const src = ${JSON.stringify(src)};
      const s = (column, code) => ({ file: "s1.spec.ts", line: 2, column, code, message: "y" });
      const a = { files: 5, diagnostics: [src, s(3, 2322)], nocheck: ["z.spec.ts"], wallMs: 10, peakRssMb: 100 };
      const b = { files: 5, diagnostics: [src, s(3, 2345), s(9, 2322), s(20, 2554), s(20, 2554)],
        nocheck: ["z.spec.ts", "w.spec.ts"], wallMs: 20, peakRssMb: 300 };
      console.log(JSON.stringify(m.mergeChunkResults([a, b])));
    `) as {
      files: number;
      diagnostics: Diag[];
      nocheck: string[];
      wallMs: number;
      peakRssMb: number;
    };
    expect(r.diagnostics.filter((d) => d.file === "src/b.ts")).toHaveLength(1);
    expect(r.diagnostics.filter((d) => d.code === 2554)).toHaveLength(2);
    expect(r.diagnostics).toHaveLength(6);
    expect(r.nocheck).toEqual(["w.spec.ts", "z.spec.ts"]);
    expect(r.files).toBe(5);
    expect(r.peakRssMb).toBe(300);
    expect(r.wallMs).toBe(30);
  });

  it("RED: chunks that read different file lists (a config change mid-run) refuse to merge", () => {
    const r = chunks(`
      try {
        m.mergeChunkResults([{ files: 5, diagnostics: [], nocheck: [] }, { files: 6, diagnostics: [], nocheck: [] }]);
        console.log(JSON.stringify({ threw: false }));
      } catch (e) { console.log(JSON.stringify({ threw: true, message: e.message })); }
    `) as { threw: boolean; message?: string };
    expect(r.threw).toBe(true);
    expect(r.message).toMatch(/file lists differ/);
  });

  it("a real program: K=3 at 2 at a time gives exactly the diagnostics of the one-program run (K=1)", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ct-chunks-"));
    const put = (f: string, text: string) => writeFileSync(path.join(dir, f), text);
    put(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          target: "es2020",
          module: "commonjs",
          types: [],
          skipLibCheck: true,
        },
        include: ["*.ts"],
      }),
    );
    put("a.ts", "export const a: number = 1;\n");
    put("b.ts", "export const b: string = 2;\n"); // a SOURCE error every chunk reports
    put("s1.spec.ts", 'import { a } from "./a";\nexport const x: string = a;\n');
    put("s2.spec.ts", "export const ok = 1;\n");
    put("s3.spec.ts", 'export const y: number = "q";\nexport const z: boolean = 3;\n');
    put("s4.spec.ts", "export const w: string = 4;\n");
    const cfg = path.join(dir, "tsconfig.json");
    const r = chunks(`
      const run = (chunks, parallel) => m.runChunks({ worker: ${JSON.stringify(WORKER)},
        config: ${JSON.stringify(cfg)}, chunks, parallel, heapMb: 1024 });
      const one = await run(1, 1);
      const three = await run(3, 2);
      console.log(JSON.stringify({ one, three }));
    `) as {
      one: { diagnostics: Diag[]; chunks: unknown[] };
      three: { diagnostics: Diag[]; chunks: unknown[] };
    };
    expect(r.one.chunks).toHaveLength(1);
    expect(r.three.chunks).toHaveLength(3);
    expect(r.one.diagnostics).toHaveLength(5);
    expect(r.three.diagnostics.map(key).sort()).toEqual(r.one.diagnostics.map(key).sort());
    // Each chunk really checked a slice: the source error in every chunk (3) + the 4 spec errors once = 7, never the
    // 15 that three whole programs would report.
    const perChunk = (r.three.chunks as Array<{ diagnostics: number }>).map((c) => c.diagnostics);
    expect(perChunk.reduce((a, b) => a + b, 0)).toBe(7);
  });

  it("RED: a chunk whose worker fails fails the whole run (never a partial merge)", () => {
    const r = chunks(`
      try {
        await m.runChunks({ worker: ${JSON.stringify(WORKER)}, config: "no-such-dir/tsconfig.json", chunks: 2,
          parallel: 2, heapMb: 1024 });
        console.log(JSON.stringify({ threw: false }));
      } catch (e) { console.log(JSON.stringify({ threw: true, message: e.message })); }
    `) as { threw: boolean; message?: string };
    expect(r.threw).toBe(true);
    expect(r.message).toMatch(/chunk 1 of 2|chunk 2 of 2/);
  });
});
