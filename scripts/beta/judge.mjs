// One headless Sonnet call per UI head. Mechanical failures decide first; the model only ever adds findings.
import { BETA_JUDGE_MODEL } from "./config.mjs";

export function assertJudgeModel(model) {
  if (!/^(sonnet|haiku)$|^claude-(sonnet|haiku)-/.test(model ?? ""))
    throw new Error(`beta judge runs on Haiku or Sonnet only (owner rule), got ${model}`);
}

export function mechanicalFailures(flow) {
  const out = [];
  for (const l of flow) {
    const why = [];
    if (l.ok === false) why.push(`step ${l.step} failed`);
    if (l.consoleErrors?.length) why.push(`console error: ${l.consoleErrors[0]}`);
    for (const r of l.failedRequests ?? []) why.push(`${r.status} on ${r.url}`);
    if (why.length)
      out.push({ row: l.row, width: l.width, severity: "high", text: why.join("; ") });
  }
  return out;
}

const parse = (t) => {
  try {
    const j = JSON.parse(String(t).trim());
    return (j.verdict === "PASS" || j.verdict === "FAIL") && Array.isArray(j.findings) ? j : null;
  } catch {
    return null;
  }
};

/** spawn(model, promptInput) -> the model's text. Injected so tests never launch a model. */
export function judge({ flow, manifest, dir, spawn, model = BETA_JUDGE_MODEL, prompt = "" }) {
  assertJudgeModel(model);
  const findings = mechanicalFailures(flow);
  if (!manifest.rows.length)
    findings.push({
      row: "-",
      width: 0,
      severity: "high",
      text: "no rows to judge: nothing was captured",
    });
  const seen = new Set(flow.map((l) => l.row));
  for (const row of manifest.rows)
    if (!seen.has(row))
      findings.push({ row, width: 0, severity: "high", text: "row missing from the flow log" });
  if (findings.length) return { verdict: "FAIL", findings, modelCalled: false };
  const input = `${prompt}\n\nCapture folder: ${dir}\nRows: ${manifest.rows.join(", ")}\nFlow log lines: ${flow.length}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const j = parse(spawn(model, input));
    if (j) return { verdict: j.verdict, findings: j.findings, modelCalled: true };
  }
  return {
    verdict: "FAIL",
    findings: [
      { row: "-", width: 0, severity: "high", text: "judge returned no valid JSON twice" },
    ],
    modelCalled: true,
  };
}
