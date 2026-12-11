import { fmtDate } from "@/lib/formatting";
import type { StopPod } from "@/lib/api/routes";

/** W-1913 PR-B (owner S3 note): one muted line on a stop whose order was moved to another customer after delivery. */
export function movedFromText(m: StopPod["movedFrom"]): string | null {
  if (!m) return null;
  const by = m.movedBy ? ` by ${m.movedBy}` : "";
  const why = m.reason?.trim() ? `: ${m.reason.trim()}` : "";
  return `Moved from ${m.customerName ?? "another customer"} on ${fmtDate(m.movedAt)}${by}${why}`;
}

export function MovedFromLine({ movedFrom }: { movedFrom: StopPod["movedFrom"] }) {
  const text = movedFromText(movedFrom);
  return text ? <p className="text-xs text-navy/60">{text}</p> : null;
}
