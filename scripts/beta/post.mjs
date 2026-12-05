// Line 1 of a BETA comment is built by code only, never copied from model text. gate-delta.jq counts it.
import { BETA_WIDTHS } from "./config.mjs";

const SHA = /^[0-9a-f]{40}$/;
const must40 = (h) => {
  if (!SHA.test(h)) throw new Error(`head must be a 40-hex sha, got ${h}`);
  return h;
};

// What the tree was built from. Before the verdict, so the gate's `at <head> .* · PASS` still counts the line.
const builtPart = (b) =>
  !b ? "" : b.kind === "merge" ? ` · merge ${must40(b.sha).slice(0, 10)}` : " · merge none";

export function runLine({ n, head, host, verdict, built }) {
  if (verdict !== "PASS" && verdict !== "FAIL")
    throw new Error(`verdict must be PASS or FAIL, got ${verdict}`);
  return `BETA · #${Number(n)} at ${must40(head)} · ${host} · web ${BETA_WIDTHS.join("/")}${builtPart(built)} · ${verdict}`;
}
export function carryLine({ n, head, old }) {
  return `BETA · #${Number(n)} at ${must40(head)} · carry from ${must40(old).slice(0, 10)} · no UI change · PASS`;
}

/** Findings are one flat line each, so model text can never start a line with BETA. */
export function buildBody({ line1, findings = [], dir }) {
  const flat = (s) =>
    String(s ?? "")
      .replace(/\s+/g, " ")
      .trim();
  const lines = [
    line1,
    ...findings.map(
      (f) => `- [${flat(f.row)}@${flat(f.width)} ${flat(f.severity)}] ${flat(f.text)}`,
    ),
  ];
  if (dir) lines.push(`captures (machine-local): ${dir}`);
  return lines.join("\n");
}

/** deps: { leak(text) -> {ok, out}, headNow() -> sha, comment(text), unclaim(), requeue() }. */
export function post({ n, head, line1, findings, dir }, deps) {
  const body = buildBody({ line1, findings, dir });
  const leak = deps.leak(body);
  if (!leak.ok) return { posted: false, reason: `leak-check blocked the post: ${leak.out}` };
  if (deps.headNow() !== head) {
    deps.requeue();
    return { posted: false, reason: "head moved; re-queued" };
  }
  deps.comment(body);
  deps.unclaim();
  return { posted: true };
}
