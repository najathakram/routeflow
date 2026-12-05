// The line run-next appends to local-assets/beta/runs.jsonl. A dry run prints its comment instead of posting it, so it
// must never read as "posted": it logs posted:false, dryRun:true and wouldPost.
export function runRecord(out, { host, dryRun, at }) {
  if (!dryRun) return { at, host, dryRun: false, ...out };
  const { posted, ...rest } = out;
  return { at, host, dryRun: true, ...rest, posted: false, ...(posted ? { wouldPost: true } : {}) };
}

/** --no-carry skips the carry path so a dry run captures for real; it only means anything on a dry run. */
export function allowCarry({ dryRun, noCarry }) {
  if (noCarry && !dryRun) throw new Error("--no-carry is for --dry-run only");
  return !noCarry;
}
