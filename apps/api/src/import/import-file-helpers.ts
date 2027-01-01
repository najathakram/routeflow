import { ForbiddenException } from "@nestjs/common";
import { parse } from "csv-parse/sync";
import { API_ERROR_CODES } from "../common/api-error-codes";

/** Lowercase + collapse whitespace — the "unique within the file" key for name-only matching. */
export function normalizeNameKey(name: string): string {
  return name.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * B858/B859 file-level entitlement gate (import.service.ts's `importProducts`): tells a genuine
 * entitlement DENIAL apart from an entitlement-check OUTAGE, so the gate's catch never turns an
 * outage into a false "needs the flag" skip (SA-1193: a denial skips the column; an outage refuses the file).
 *
 * The three asserts this backs (`ProductsService.assertMsrpAllowed` / `assertCanFlagTobacco` /
 * `assertReorderAllowed`) only ever throw a `ForbiddenException` for an actual denial — a plain
 * message (tobacco/msrp) or `buildPlanGateBody`'s `{ code: "PLAN_GATE", ... }` (msrp/reorder).
 * `assertReorderAllowed` can ALSO throw a `ForbiddenException` shaped by `buildPlanFlagDenial` as
 * `{ code: "PLAN_GATE_UNAVAILABLE", ... }` when entitlement resolution itself failed — that is an
 * outage wearing a `ForbiddenException`, not a denial, and must never be relabelled. Any other
 * thrown value (a DB/network error, or anything not a `ForbiddenException`) is unambiguously an
 * outage too.
 */
export function isEntitlementDenial(e: unknown): boolean {
  if (!(e instanceof ForbiddenException)) return false;
  const body = e.getResponse();
  const code =
    typeof body === "object" && body !== null ? (body as { code?: unknown }).code : undefined;
  return code !== API_ERROR_CODES.PLAN_GATE_UNAVAILABLE;
}

/**
 * The file's raw shape: its header row (the keyed rows from parseCsv keep only the last copy of a repeated name) and the
 * 1-based data rows that carry a non-blank cell beyond the header (relax_column_count would drop them silently).
 */
export function csvShape(buffer: Buffer): [string[], number[]] {
  try {
    const all: string[][] = parse(buffer.toString("utf8"), {
      columns: false,
      skip_empty_lines: true,
      relax_column_count: true,
      relax_quotes: true,
      trim: true,
      bom: true,
    });
    const header = all[0] ?? [];
    const overlong: number[] = [];
    all.slice(1).forEach((r, i) => {
      if (r.length > header.length && r.slice(header.length).some((c) => c.trim() !== ""))
        overlong.push(i + 1);
    });
    return [header, overlong];
  } catch {
    return [[], []];
  }
}
