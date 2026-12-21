# scripts/ci: the PR checks outside Verify

| Check          | Workflow           | Runs on                                                                                                                                           | Run it locally                                                                                                     |
| -------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `light-check`  | `light-check.yml`  | PRs touching `.claude/**`, `docs/**`, `**.md`, `.vscode/**`, `LICENSE`, `local-assets/**` (the paths `ci.yml` ignores); every master push         | `RF_VERIFY_LANE=static CI=true node scripts/campaign-check.mjs && node scripts/campaign-check.mjs --static-claims` |
| `pr-form`      | `pr-form.yml`      | every PR, docs-only included                                                                                                                      | `GITHUB_REPOSITORY=<owner/repo> PR_NUMBER=<n> node scripts/ci/pr-form.mjs` (needs `gh` signed in)                  |
| `new-clones`   | `new-clones.yml`   | every PR (not on body edits)                                                                                                                      | `node scripts/ci/new-clones.mjs --base origin/master`                                                              |
| `secrets-scan` | `secrets-scan.yml` | every PR, docs-only included (PR commits only)                                                                                                    | `gitleaks git --config .gitleaks.toml --log-opts="origin/master..HEAD"`                                            |
| `tool-tests`   | `tool-tests.yml`   | PRs touching `tools/**`, `scripts/fleet/**`, `scripts/ci/**`, `.github/workflows/**` or a file those tests read (its `paths:`); every master push | `npm run ops:test && node scripts/ci/run-self-tests.mjs tools scripts/fleet`                                       |

All four: no `npm ci`, pinned actions, one run per PR (`concurrency` cancels superseded runs). The check
names are a contract: the merge script requires them by name.

`ci.yml` (2026-11-30): `Lane <id>` jobs, one per row of `LANES` in `scripts/ci-lanes.mjs`, and one final
`Verify` that is red unless every lane passed. On a PR the final `Verify` also merges the jest lanes'
campaign reports (`node scripts/ci-lanes.mjs --merge-campaign`) and runs `campaign-check` report coverage.
Every master push runs the cross-cutting lanes, `Parity`, `tool-tests` and `light-check`.

- `master-green.mjs`: the merge desk's probe. `node scripts/ci/master-green.mjs [--json]` exits 0 green or
  pending, 1 red (stop merging; names the commit and its PR; also a check missing on 3 commits in a
  row), 2 probe failed.
- `path-filters.mjs`: `path-filters.test.mjs` fails when a test run by a path-filtered workflow reads a
  file outside that workflow's `paths:`, directly or through a module it imports (the 2026-11-29
  hooks-sync break). Add the file to `paths:`.

Tests of these scripts: `node --test scripts/ci/*.test.mjs` (`workflows.test.mjs` fails on any action
not pinned to a commit sha, and pins the names above).

Design Gate rule: `DESIGN_GATE_MODE` at the top of `scripts/ci/pr-form.mjs`. `"warn"` (tonight) annotates
a code PR that has no Design Gate; `"error"` fails it. Flip it together with stop.mjs Gate 6. The
`Bookkeeping-Follow-Up: pending` trailer rule is always an error.
