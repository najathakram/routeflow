// W-1609 (lead ruling 2026-12-01): the api type check (src + specs, scripts/check-types-ratchet.mjs) as K programs.
// Chunk k of K holds every NON-spec root plus the specs whose sorted index i has i % K === k - 1, so a spec is checked
// once and always against the full source. The chunks run `parallel` at a time, each in its own worker process
// (scripts/lib/check-types-worker.mjs), and their diagnostics are merged, deduplicated on (file, line, column, code)
// (mergeChunkResults): a source diagnostic every chunk reports counts once. The verdict rules are unchanged
// (check-types-ratchet-core.mjs evaluate()).
// 12-01, the real api program: one program 565 diagnostics, peak 12,728 MB RSS, 272 s; K=8 at 2 at a time the same
// 565 by position and code, chunk peaks 4,655-5,196 MB, 308 s on the same PC. CHECK_TYPES_CHUNKS=1 is one program.
import { spawn } from "node:child_process";
import path from "node:path";

export const DEFAULT_CHUNKS = 8;
export const DEFAULT_PARALLEL = 2;
const SPEC = /\.spec\.ts$/;
const whole = (raw, lo, hi) => {
  const s = String(raw ?? "").trim();
  const n = /^\d+$/.test(s) ? Number(s) : NaN;
  return n >= lo && n <= hi ? n : null;
};

/** { chunks, parallel }: CHECK_TYPES_CHUNKS (1-32, default 8) and CHECK_TYPES_PARALLEL (1-chunks, default 2). */
export function chooseChunks(env = process.env) {
  const chunks = whole(env.CHECK_TYPES_CHUNKS, 1, 32) ?? DEFAULT_CHUNKS;
  const parallel = Math.min(chunks, whole(env.CHECK_TYPES_PARALLEL, 1, 32) ?? DEFAULT_PARALLEL);
  return { chunks, parallel };
}

// A chunk peaks near 5.4 GB (K=8), so its heap ceiling is at most 8192 MB: two runaway chunks at once can never
// claim the 2 x 12288 MB the one-program heap would allow. K = 1 keeps the one-program heap.
export const CHUNK_HEAP_CAP_MB = 8192;
export const chunkHeapMb = (heapMb, chunks) =>
  chunks === 1 ? heapMb : Math.min(heapMb, CHUNK_HEAP_CAP_MB);

/** The root files of chunk k (1-based) of K. K = 1: every file, in the config's order. */
export function chunkRoots(fileNames, k, K) {
  if (K === 1) return [...fileNames];
  const specs = fileNames.filter((f) => SPEC.test(f)).sort();
  return [...fileNames.filter((f) => !SPEC.test(f)), ...specs.filter((_, i) => i % K === k - 1)];
}

// A diagnostic's identity is its position and code, never its message: TypeScript prints a union's members in
// type-creation order, which differs between programs (12-01: one diagnostic of 565 printed its union differently
// in K=8 than in one program, at the same file, line and code).
export const diagKey = (d) => JSON.stringify([d.file, d.line, d.column ?? 0, d.code]);

/**
 * One result from the chunk results: @ts-nocheck files unioned, and each diagnostic key kept as many times as the
 * ONE chunk that reports it most (a source diagnostic every chunk reports counts once; two real diagnostics at one
 * position, which one program would also report twice, stay two).
 */
export function mergeChunkResults(results) {
  const files = new Set(results.map((r) => r.files));
  if (files.size > 1)
    throw new Error(
      `check-types (api): the chunks' file lists differ (${[...files].join(" vs ")})`,
    );
  const best = new Map(); // key -> the longest list of that key's diagnostics in any one chunk
  for (const r of results) {
    const mine = new Map();
    for (const d of r.diagnostics) mine.set(diagKey(d), [...(mine.get(diagKey(d)) ?? []), d]);
    for (const [k, list] of mine) if (list.length > (best.get(k)?.length ?? 0)) best.set(k, list);
  }
  return {
    files: results[0]?.files ?? 0,
    diagnostics: [...best.values()].flat(),
    nocheck: [...new Set(results.flatMap((r) => r.nocheck ?? []))].sort(),
    wallMs: results.reduce((n, r) => n + (r.wallMs ?? 0), 0),
    peakRssMb: Math.max(0, ...results.map((r) => r.peakRssMb ?? 0)),
  };
}

function runWorker({ worker, config, k, K, heapMb, env }) {
  const heapFlag = `--max-old-space-size=${heapMb}`;
  const nodeOptions = [env.NODE_OPTIONS ?? "", heapFlag].join(" ").trim();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [heapFlag, worker, config, String(k), String(K)], {
      cwd: path.dirname(config),
      env: { ...env, NODE_OPTIONS: nodeOptions },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (b) => (stdout += b));
    child.stderr.on("data", (b) => (stderr += b));
    child.on("error", (error) =>
      resolve({ status: null, signal: null, stdout, stderr: String(error) }),
    );
    child.on("close", (status, signal) => resolve({ status, signal, stdout, stderr }));
  });
}

/**
 * Run K chunk workers, `parallel` at a time; resolves to the merged result plus per-chunk { k, wallMs, peakRssMb,
 * diagnostics }. A chunk that fails (status, OOM, no output) rejects the whole run with `.exit` = that worker's
 * { status, signal, stderr }: never a partial merge.
 */
export async function runChunks({ worker, config, chunks, parallel, heapMb, env = process.env }) {
  const results = new Array(chunks);
  let next = 1;
  let failed = null;
  const lane = async () => {
    while (!failed && next <= chunks) {
      const k = next++;
      const exit = await runWorker({ worker, config, k, K: chunks, heapMb, env });
      const line = exit.stdout.trim().split("\n").pop();
      if (exit.status !== 0 || !line) {
        failed ??= Object.assign(
          new Error(
            `check-types (api): chunk ${k} of ${chunks} failed (status ${exit.status}, signal ${exit.signal})`,
          ),
          { exit },
        );
        return;
      }
      results[k - 1] = JSON.parse(line);
    }
  };
  await Promise.all(Array.from({ length: Math.min(parallel, chunks) }, lane));
  if (failed) throw failed;
  return {
    ...mergeChunkResults(results),
    chunks: results.map((r, i) => ({
      k: i + 1,
      wallMs: r.wallMs,
      peakRssMb: r.peakRssMb,
      diagnostics: r.diagnostics.length,
    })),
  };
}
