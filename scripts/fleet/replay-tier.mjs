#!/usr/bin/env node
// Replay scripts/review-tier.mjs over the last N merged PRs and print every PR it rates LOWER RISK
// (a higher tier number) than the tier the PR was given on the board (read from "Tier N" in its title,
// body or labels; the lower number wins). The desk trusts the classifier only if this prints zero cases.
// usage: replay-tier.mjs [--limit 100]
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ghRun, loadConfig } from "./lib.mjs";
import { defaultTierOf } from "./merge-desk.mjs";

export const statedTier = (pr) => {
  const text = [pr.title, pr.body, ...(pr.labels ?? []).map((l) => l.name)].join("\n");
  const tiers = [...text.matchAll(/\btier[\s-]*([12])\b/gi)].map((m) => Number(m[1]));
  return tiers.length ? Math.min(...tiers) : null;
};

/** Path class = first two segments ("apps/mobile/"), or the top folder for shallow paths. */
export const pathClass = (p) => {
  const parts = p.split("/");
  return parts.length > 2 ? `${parts[0]}/${parts[1]}/` : parts.length === 2 ? `${parts[0]}/` : p;
};

export async function replay({
  gh = ghRun,
  limit = 100,
  config = loadConfig(),
  log = console,
} = {}) {
  const prs = JSON.parse(
    gh([
      "pr",
      "list",
      "--repo",
      config.repo,
      "--state",
      "merged",
      "--limit",
      String(limit),
      "--json",
      "number,title,body,labels,files",
    ]),
  );
  const cases = [];
  let unstated = 0;
  for (const pr of prs) {
    const board = statedTier(pr);
    if (board === null) {
      unstated++;
      continue;
    }
    // review-tier --pr asks gh for the files; answer from the list data, no extra calls.
    const fake = () => JSON.stringify({ files: pr.files });
    const got = await defaultTierOf(pr.number, fake);
    if (got.tier > board) {
      cases.push({
        number: pr.number,
        board,
        classifier: got.tier,
        reason: got.reason,
        first: pr.files[0]?.path,
        classes: [...new Set(pr.files.map((f) => pathClass(f.path)))],
      });
      log.log(
        `UNDER-RATED #${pr.number}: board tier ${board}, classifier tier ${got.tier} (${got.reason}) [${pr.files[0]?.path}]`,
      );
    }
  }
  log.log(
    `replay: ${prs.length} merged PRs, ${prs.length - unstated} with a stated tier, ${unstated} without; ` +
      `${cases.length} under-rated by the classifier`,
  );
  const classes = [...new Set(cases.flatMap((c) => c.classes))].sort();
  if (classes.length)
    log.log(
      `replay: under-rated path classes (put in config untrustedPrefixes): ${classes.join(" ")}`,
    );
  log.log(
    cases.length === 0
      ? "replay: classifier may be trusted (set trustedClassifier true)"
      : "replay: classifier under-rates the classes above; keep them in untrustedPrefixes (or trustedClassifier false)",
  );
  return cases;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf("--limit");
  await replay({ limit: i > 0 ? Number(process.argv[i + 1]) : 100 });
}
