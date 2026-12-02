import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

// W-1609 (lead ruling 2026-12-01, K=8 accepted): apps/api check-types compiles src + specs as K programs, each
// holding every non-spec root plus one slice of the specs, run P at a time, and merges their diagnostics
// deduplicated. The probe (12-01, final build) measured K=8 at 4,655-5,196 MB per chunk against 12,728 MB for one
// program, with the same 565 diagnostics (an earlier build state of the same day gave 550 and 12,536 MB; the
// runner's header carries the final numbers). These cases drive the real ESM module (and a real, tiny TypeScript program) through a
// `node --input-type=module` child, as check-types-ratchet-script.spec.ts does.

const API_DIR = path.resolve(__dirname, "../..");
const CHUNKS = pathToFileURL(path.join(API_DIR, "scripts/lib/check-types-chunks.mjs")).href;
const WORKER = path.join(API_DIR, "scripts/lib/check-types-worker.mjs");

function chunks(body: string, timeoutMs = 90_000): unknown {
  const res = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", `import * as m from "${CHUNKS}";\n${body}`],
    {
      encoding: "utf8",
      env: (({ CHECK_TYPES_CHUNKS: _c, CHECK_TYPES_PARALLEL: _p, ...rest }) => rest)(process.env),
      // A runner that never returns (a hung chunk, B) must fail this test, not hang jest: spawnSync blocks the
      // event loop, so jest's own timeout cannot fire.
      timeout: timeoutMs,
    },
  );
  if (res.error) throw new Error(`chunks shim did not finish: ${res.error.message}`);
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

  // W-1609 B (R-732, pc-7): runner hardening. Stub workers stand in for the real one: argv is
  // [heap flag, worker, config, k, K], and a worker prints one JSON line and exits 0.
  const stubDir = mkdtempSync(path.join(tmpdir(), "rf-chunk-stub-"));
  const stub = (name: string, body: string) => {
    const f = path.join(stubDir, name);
    writeFileSync(f, "const k = Number(process.argv[3]);\n" + body + "\n");
    return f;
  };
  const okLine = (wallMs: number) =>
    "console.log(JSON.stringify({ files: 3, diagnostics: [], nocheck: [], wallMs: " +
    wallMs +
    ", peakRssMb: 10 }));";
  const runStub = (worker: string, opts: string) =>
    chunks(
      `
      const t0 = Date.now();
      try {
        const r = await m.runChunks({ worker: ${JSON.stringify(worker)},
          config: ${JSON.stringify(path.join(stubDir, "tsconfig.json"))}, heapMb: 256, ${opts} });
        console.log(JSON.stringify({ threw: false, wallMs: r.wallMs, ms: Date.now() - t0 }));
      } catch (e) { console.log(JSON.stringify({ threw: true, message: e.message, ms: Date.now() - t0 })); }
    `,
      25_000,
    ) as { threw: boolean; message?: string; wallMs?: number; ms: number };

  it("RED: a chunk that never exits is killed at the per-chunk timeout and fails loud, naming it", () => {
    const hang = stub("hang.js", "setInterval(() => {}, 1000);");
    const r = runStub(hang, "chunks: 1, parallel: 1, timeoutMs: 1500");
    expect(r.threw).toBe(true);
    expect(r.message).toMatch(/chunk 1 of 1 timed out after 1\.5 s/);
    expect(r.ms).toBeLessThan(15_000);
  });

  it("the per-chunk timeout is 900 s by default; CHECK_TYPES_CHUNK_TIMEOUT_SEC (1-7200 s) wins", () => {
    const r = chunks(`console.log(JSON.stringify([0, "1200", "0", "9999", "x"].map((v) =>
      m.chunkTimeoutMs(v === 0 ? {} : { CHECK_TYPES_CHUNK_TIMEOUT_SEC: v }))));`);
    expect(r).toEqual([900_000, 1_200_000, 900_000, 900_000, 900_000]);
  });

  it("a worker's real non-zero exit fails the run with its status", () => {
    const r = runStub(
      stub("exit3.js", "process.exit(3);"),
      "chunks: 2, parallel: 1, timeoutMs: 60000",
    );
    expect(r.threw).toBe(true);
    expect(r.message).toMatch(/chunk 1 of 2 failed \(status 3/);
  });

  it("RED: a truncated JSON line names its chunk instead of a bare SyntaxError", () => {
    const trunc = stub("trunc.js", 'console.log(\'{"files": 3, "diagno\');');
    const r = runStub(trunc, "chunks: 1, parallel: 1, timeoutMs: 60000");
    expect(r.threw).toBe(true);
    expect(r.message).toMatch(/chunk 1 of 1 printed a line that is not JSON/);
  });

  it("RED: the first failure kills the sibling workers (no waiting out a hung chunk)", () => {
    const w = stub("one-fails.js", "if (k === 1) process.exit(3);\nsetInterval(() => {}, 1000);");
    const r = runStub(w, "chunks: 2, parallel: 2, timeoutMs: 120000");
    expect(r.threw).toBe(true);
    expect(r.message).toMatch(/chunk 1 of 2 failed/);
    expect(r.ms).toBeLessThan(20_000);
  });

  it("RED: wallMs is the run's elapsed time, not the sum of the chunks'", () => {
    const r = runStub(stub("ok.js", okLine(5000)), "chunks: 4, parallel: 4, timeoutMs: 60000");
    expect(r.threw).toBe(false);
    expect(r.wallMs).toBeLessThanOrEqual(r.ms);
    expect(r.wallMs).toBeLessThan(20_000);
  });

  it("no spec augments globals and no new spec is a script (chunks would type-check it unlike one program)", () => {
    // A spec with no top-level import/export is a TypeScript script: its top-level names are global, so two of
    // them colliding is an error in one program but not when they land in different chunks. These 12 predate the
    // chunks (12-02); a new spec must be a module (add an import, or an empty export statement).
    const SCRIPT_SPECS = [
      "src/auth/auth-isolation.spec.ts",
      "src/billing/billing-catchup-dryrun.spec.ts",
      "src/common/campaign-check-force-timeout.spec.ts",
      "src/common/driver-fixture.spec.ts",
      "src/common/live-target-guard.spec.ts",
      "src/common/protected-slugs.spec.ts",
      "src/common/recover-calendar-day.spec.ts",
      "src/common/tenant-units-apply.spec.ts",
      "src/common/tenant-units-plan.spec.ts",
      "src/common/test-tenants.guard.spec.ts",
      "src/instrument.spec.ts",
      "src/returns/refund-module-cycle.spec.ts",
    ];
    const ls = spawnSync("git", ["ls-files", "-z", "--", "*.spec.ts"], {
      cwd: API_DIR,
      encoding: "utf8",
    });
    const specs = ls.stdout.split("\0").filter(Boolean);
    expect(specs.length).toBeGreaterThan(100);
    const augment: string[] = [];
    const scripts: string[] = [];
    for (const f of specs) {
      const text = readFileSync(path.join(API_DIR, f), "utf8");
      if (/^\s*declare\s+(global|module|namespace)\b/m.test(text)) augment.push(f);
      if (!/^\s*(import|export)\b/m.test(text)) scripts.push(f);
    }
    expect(augment).toEqual([]);
    expect(scripts.filter((f) => !SCRIPT_SPECS.includes(f))).toEqual([]);
  });

  // ─── W-1609 B2: the pin (check-types-pin.mjs, CI job type-check-chunk-pin) ──────────────────────────
  type Pin = { ok: boolean; lines: string[] };
  const pin = (one: unknown, chunked: unknown): Pin =>
    chunks(
      `console.log(JSON.stringify(m.pinDiff(${JSON.stringify(one)}, ${JSON.stringify(chunked)})));`,
    ) as Pin;
  const d = (file: string, line: number, code: number, message = "m"): Diag => ({
    file,
    line,
    column: 1,
    code,
    message,
  });
  const ONE = {
    files: 3,
    nocheck: ["src/x.ts"],
    diagnostics: [
      d("src/a.spec.ts", 1, 2339),
      d("src/a.spec.ts", 1, 2339),
      d("src/b.ts", 2, 2322, "A | B"),
    ],
  };

  it("pin: equal by position and code passes, even when a union prints in another order", () => {
    const chunked = {
      ...ONE,
      diagnostics: [...ONE.diagnostics.slice(0, 2), d("src/b.ts", 2, 2322, "B | A")],
    };
    expect(pin(ONE, chunked)).toEqual({ ok: true, lines: [] });
  });

  it("RED pin: a count that differs at one position (2 vs 1) is a difference, not a dedup", () => {
    expect(pin(ONE, { ...ONE, diagnostics: ONE.diagnostics.slice(1) })).toEqual({
      ok: false,
      lines: [`${JSON.stringify(["src/a.spec.ts", 1, 1, 2339])}: one program 2, chunks 1`],
    });
  });

  it("RED pin: a diagnostic only the chunks report, a file count and a @ts-nocheck list each differ", () => {
    const r = pin(ONE, {
      files: 4,
      nocheck: [],
      diagnostics: [...ONE.diagnostics, d("src/c.spec.ts", 9, 2345)],
    });
    expect(r.ok).toBe(false);
    expect(r.lines).toEqual([
      "files: one program 3, chunks 4",
      "@ts-nocheck: one program [src/x.ts], chunks []",
      `${JSON.stringify(["src/c.spec.ts", 9, 1, 2345])}: one program 0, chunks 1`,
    ]);
  });

  it("the ratchet runs the chunks; ci.yml pins them to one program on a master push, report-only", () => {
    const pinScript = readFileSync(path.join(API_DIR, "scripts/check-types-pin.mjs"), "utf8");
    expect(pinScript).toMatch(/process\.env\.CI !== "true"/);
    expect(pinScript).toMatch(/::error title=\$\{TITLE\}::\$\{sha\}/);
    const ci = readFileSync(path.join(API_DIR, "../../.github/workflows/ci.yml"), "utf8").replace(
      /\r\n/g,
      "\n",
    );
    const job = ci.slice(
      ci.indexOf("\n  type-check-chunk-pin:\n"),
      ci.indexOf("\n  # ─── Playwright E2E"),
    );
    expect(job).toMatch(/^ {4}name: type-check-chunk-pin$/m);
    expect(job).toMatch(/^ {4}if: github\.event_name == 'push'$/m);
    expect(job).toMatch(/^ {8}run: node apps\/api\/scripts\/check-types-pin\.mjs$/m);
    const green = readFileSync(path.join(API_DIR, "../../scripts/ci/master-green.mjs"), "utf8");
    expect(green).not.toMatch(/type-check-chunk-pin/); // report-only until the 7-day follow-up
  });
});
