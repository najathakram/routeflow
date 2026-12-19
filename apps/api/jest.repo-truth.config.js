const path = require("path");
const base = require("./package.json").jest;
const {
  findCrossWorkspaceSpecs,
  specPathsRegex,
} = require("../../scripts/lib/cross-workspace-specs.cjs");

// Every api spec that reads another workspace's source is DERIVED (scripts/lib/cross-workspace-specs.cjs), so a
// new one is on this lane the day it is written; cross-workspace-lane.spec.ts pins the derivation.
// `-script.spec.ts` specs already run in the serial script lane (script-spec-lane.spec.ts: exactly one lane each).
const derived = (findCrossWorkspaceSpecs(path.resolve(__dirname, "../.."))["apps/api"] || [])
  .map((s) => s.spec)
  .filter((spec) => !spec.endsWith("-script.spec.ts"));

// The hand-kept names are the specs that guard repo truth WITHOUT matching the detector's shape (they walk the
// api's own tree, or read a file the detector cannot see by name), plus the derivation's own spec.
const handKept =
  "(docs-truth|no-server-clock-number-year|no-dead-deps|no-single-schema-path|client-page-params|no-react-skew-hacks|next-version|audit-allowlist-retired|bugs-self-test-script|leak-check-self-test-script|denied-identifiers|size-ratchet|codeless-refusal\\.ratchet|owner-report-db-url|no-collection-time-clock-fuse|cleanup-imported-no-client|no-hand-typed-open-invoice-statuses|no-hand-typed-enum-mirrors|graph-core|no-stray-pipeline-state|cross-workspace-lane|invoice-delete-sites\\.pin|write-off-ledger\\.pin)\\.spec\\.ts$";

module.exports = {
  ...base,
  // Never inherit the campaign reporter: it would overwrite .campaign/runs/api.json
  // with only this lane's results and turn campaign-check falsely RED.
  reporters: ["default"],
  // W-989: the discount-dark default mocks @routeflow/pricing; these repo-truth specs never read the mode, and the
  // size-ratchet self-test plants a tree without packages/.
  setupFilesAfterEnv: [],
  // One string (turbo-inputs.spec.ts builds a RegExp from it).
  testRegex: derived.length ? `${handKept}|${specPathsRegex(derived)}` : handKept,
  testPathIgnorePatterns: ["/node_modules/"],
};
