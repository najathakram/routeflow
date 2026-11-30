#!/usr/bin/env node
// Prints, and with --apply sets, branch protection on master through gh api: required status checks from
// config.json (requiredAlways only: checks that run on EVERY PR; a path-filtered check would block docs PRs
// forever), not strict (the desk gates freshness), no force pushes, no deletions. enforce_admins is true because
// the whole fleet is one admin login; with it false the rules would bind nobody. The owner can untick it in
// Settings > Branches in an emergency.
// GitHub does not ENFORCE protection on a private repo on the Free plan; this says so plainly.
// usage: protect-master.mjs [--apply] | --remove [--apply]   (--remove DELETEs the protection)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ghJson, ghRun, loadConfig } from "./lib.mjs";

export const payload = (config) => ({
  required_status_checks: config.requiredAlways?.length
    ? { strict: false, contexts: config.requiredAlways }
    : null,
  enforce_admins: true,
  required_pull_request_reviews: null,
  restrictions: null,
  allow_force_pushes: false,
  allow_deletions: false,
});

export function main(
  argv,
  { gh = ghRun, config = loadConfig(), log = console, tmpDir = os.tmpdir() } = {},
) {
  const apply = argv.includes("--apply");
  if (argv.includes("--remove")) {
    const del = ["api", "-X", "DELETE", `repos/${config.repo}/branches/master/protection`];
    log.log(`gh ${del.join(" ")}`);
    if (!apply) {
      log.log("dry run: pass --apply to remove the protection");
      return 0;
    }
    gh(del);
    log.log("protection removed");
    return 0;
  }
  const repo = ghJson(gh, ["repo", "view", config.repo, "--json", "visibility"]).visibility;
  const body = payload(config);
  log.log(`repo ${config.repo} is ${repo}`);
  if (repo !== "PUBLIC")
    log.log(
      "WARNING: the repo is not public. GitHub Free does not ENFORCE branch protection on a private repo; the rules are stored but do nothing until it is public or on a paid plan.",
    );
  if (!body.required_status_checks)
    log.log(
      "NOTE: requiredAlways is empty, so no status check is required yet (only no force push, no deletion). Add lane 2's light-check and pr-form to requiredAlways once they run on every PR.",
    );
  log.log(`PUT repos/${config.repo}/branches/master/protection\n${JSON.stringify(body, null, 2)}`);
  if (!apply) {
    log.log("dry run: pass --apply to set it");
    return 0;
  }
  const file = path.join(tmpDir, `protect-master-${process.pid}.json`);
  fs.writeFileSync(file, JSON.stringify(body));
  try {
    gh(["api", "-X", "PUT", `repos/${config.repo}/branches/master/protection`, "--input", file]);
  } finally {
    fs.rmSync(file, { force: true });
  }
  log.log("protection set");
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
