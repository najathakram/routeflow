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

// Per-chunk wall limit (W-1609 B, R-732): a hung worker is killed and the run fails loudly. Measured chunk walls
// 12-01: 68-82 s quiet, up to 232 s loaded (one program 272-444 s), so 900 s leaves headroom.
// CHECK_TYPES_CHUNK_TIMEOUT_SEC (whole seconds, 1-7200) overrides it.
export const DEFAULT_CHUNK_TIMEOUT_SEC = 900;
export const chunkTimeoutMs = (env = process.env) =>
  (whole(env.CHECK_TYPES_CHUNK_TIMEOUT_SEC, 1, 7200) ?? DEFAULT_CHUNK_TIMEOUT_SEC) * 1000;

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

/**
 * The W-1609 pin (scripts/check-types-pin.mjs, CI job type-check-chunk-pin): the chunked result must report what
 * ONE program reports, as a count per diagKey (a message may print a union differently and still match), with the
 * same file count and @ts-nocheck list. Returns { ok, lines }: one line per difference, sorted by key.
 */
export function pinDiff(one, chunked) {
  const counts = (r) => {
    const m = new Map();
    for (const d of r.diagnostics) m.set(diagKey(d), (m.get(diagKey(d)) ?? 0) + 1);
    return m;
  };
  const a = counts(one);
  const b = counts(chunked);
  const lines = [];
  if (one.files !== chunked.files)
    lines.push(`files: one program ${one.files}, chunks ${chunked.files}`);
  const nocheck = (r) => [...(r.nocheck ?? [])].sort().join(", ");
  if (nocheck(one) !== nocheck(chunked))
    lines.push(`@ts-nocheck: one program [${nocheck(one)}], chunks [${nocheck(chunked)}]`);
  for (const k of [...new Set([...a.keys(), ...b.keys()])].sort())
    if ((a.get(k) ?? 0) !== (b.get(k) ?? 0))
      lines.push(`${k}: one program ${a.get(k) ?? 0}, chunks ${b.get(k) ?? 0}`);
  return { ok: lines.length === 0, lines };
}

function runWorker({ worker, config, k, K, heapMb, env, timeoutMs, live }) {
  const heapFlag = `--max-old-space-size=${heapMb}`;
  const nodeOptions = [env.NODE_OPTIONS ?? "", heapFlag].join(" ").trim();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [heapFlag, worker, config, String(k), String(K)], {
      cwd: path.dirname(config),
      env: { ...env, NODE_OPTIONS: nodeOptions },
      stdio: ["ignore", "pipe", "pipe"],
    });
    live.add(child);
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    const done = (r) => {
      clearTimeout(timer);
      live.delete(child);
      resolve({ ...r, timedOut });
    };
    child.stdout.on("data", (b) => (stdout += b));
    child.stderr.on("data", (b) => (stderr += b));
    child.on("error", (error) =>
      done({ status: null, signal: null, stdout, stderr: String(error) }),
    );
    child.on("close", (status, signal) => done({ status, signal, stdout, stderr }));
  });
}

/**
 * Run K chunk workers, `parallel` at a time; resolves to the merged result plus per-chunk { k, wallMs, peakRssMb,
 * diagnostics }. A chunk that fails (status, OOM, no output) rejects the whole run with `.exit` = that worker's
 * { status, signal, stderr }: never a partial merge. The first failure (a non-zero exit, no output, a line that
 * is not JSON, or the per-chunk timeout) kills every other running worker. wallMs is the run's elapsed time;
 * chunkWallMsSum adds up the chunks' own walls.
 */
export async function runChunks({
  worker,
  config,
  chunks,
  parallel,
  heapMb,
  env = process.env,
  timeoutMs = chunkTimeoutMs(env),
}) {
  const t0 = Date.now();
  const results = new Array(chunks);
  const live = new Set();
  let next = 1;
  let failed = null;
  const fail = (message, exit) => {
    failed ??= Object.assign(new Error(`check-types (api): ${message}`), { exit });
    for (const child of live) child.kill("SIGKILL");
  };
  const lane = async () => {
    while (!failed && next <= chunks) {
      const k = next++;
      const exit = await runWorker({ worker, config, k, K: chunks, heapMb, env, timeoutMs, live });
      if (failed) return; // a sibling failed first and this worker was killed: that failure stands
      const of = `chunk ${k} of ${chunks}`;
      const line = exit.stdout.trim().split("\n").pop();
      if (exit.timedOut)
        return fail(
          `${of} timed out after ${timeoutMs / 1000} s (CHECK_TYPES_CHUNK_TIMEOUT_SEC)`,
          exit,
        );
      if (exit.status !== 0 || !line)
        return fail(`${of} failed (status ${exit.status}, signal ${exit.signal})`, exit);
      try {
        results[k - 1] = JSON.parse(line);
      } catch {
        return fail(
          `${of} printed a line that is not JSON (truncated?): ${line.slice(0, 80)}`,
          exit,
        );
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(parallel, chunks) }, lane));
  if (failed) throw failed;
  const merged = mergeChunkResults(results);
  return {
    ...merged,
    wallMs: Date.now() - t0,
    chunkWallMsSum: merged.wallMs,
    chunks: results.map((r, i) => ({
      k: i + 1,
      wallMs: r.wallMs,
      peakRssMb: r.peakRssMb,
      diagnostics: r.diagnostics.length,
    })),
  };
}
