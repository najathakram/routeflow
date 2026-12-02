// graph-stamp.mjs: the stamp graph.json carries for the MCP server ("built_at_commit", its last key).
// Read by graph.mjs status, written by graph-refresh.mjs after every refresh. Tail-only I/O, graph-core.cjs only,
// so scripts/fleet/graph-job.test.mjs can test it without pulling the refresh script's dependencies in.
import fs from "node:fs";
import { createRequire } from "node:module";

const core = createRequire(import.meta.url)("./graph-core.cjs");

/**
 * The stamp the MCP server reports for this graph (graph.json's last key), or null when the file has none
 * or cannot be read. Reads only the tail, never the whole 100+ MB file.
 */
export function readGraphStamp(graph) {
  let fd = null;
  try {
    fd = fs.openSync(graph, "r");
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, core.GRAPH_STAMP_TAIL);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const m = core.parseGraphStamp(buf.toString("latin1"));
    return m ? { sha: m.sha, offset: size - len + m.index } : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/**
 * Makes graph.json's stamp say `sha` (12-02): an incremental refresh that re-extracts nothing (no changed
 * code file, or none in scope) leaves graph.json untouched, so its stamp stayed at an older sha while
 * BUILT_AT moved on, and every session's MCP said "graph may be stale". Overwrites only the 40 sha bytes in
 * place (same size; the server hot-reloads on the mtime change). "same" = already right (no write, so no
 * reload); "absent" = no stamp to fix (never adds one); "stamped" = rewritten.
 */
export function stampGraph(graph, sha) {
  if (!/^[0-9a-f]{40}$/.test(String(sha)))
    throw new Error(`stampGraph: need a 40-hex sha, got "${sha}"`);
  const cur = readGraphStamp(graph);
  if (!cur) return "absent";
  if (cur.sha === sha) return "same";
  const fd = fs.openSync(graph, "r+");
  try {
    fs.writeSync(fd, Buffer.from(sha, "latin1"), 0, 40, cur.offset);
  } finally {
    fs.closeSync(fd);
  }
  return "stamped";
}
