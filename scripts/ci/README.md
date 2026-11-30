# scripts/ci: the PR checks outside Verify

| Check          | Workflow           | Runs on                                                                                                                | Run it locally                                                                                                     |
| -------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `light-check`  | `light-check.yml`  | PRs touching `.claude/**`, `docs/**`, `**.md`, `.vscode/**`, `LICENSE`, `local-assets/**` (the paths `ci.yml` ignores) | `RF_VERIFY_LANE=static CI=true node scripts/campaign-check.mjs && node scripts/campaign-check.mjs --static-claims` |
| `pr-form`      | `pr-form.yml`      | every PR, docs-only included                                                                                           | `GITHUB_REPOSITORY=<owner/repo> PR_NUMBER=<n> node scripts/ci/pr-form.mjs` (needs `gh` signed in)                  |
| `secrets-scan` | `secrets-scan.yml` | every PR, docs-only included (PR commits only)                                                                         | `gitleaks git --config .gitleaks.toml --log-opts="origin/master..HEAD"`                                            |
| `tool-tests`   | `tool-tests.yml`   | PRs touching `tools/**`, `scripts/fleet/**`, `scripts/ci/**`, `.github/workflows/**`                                   | `npm run ops:test && node scripts/ci/run-self-tests.mjs tools scripts/fleet`                                       |

All four: no `npm ci`, pinned actions, one run per PR (`concurrency` cancels superseded runs). The check
names are a contract: the merge script requires them by name.

Tests of these scripts: `node --test scripts/ci/*.test.mjs` (`workflows.test.mjs` fails on any action
not pinned to a commit sha, and pins the names above).

Design Gate rule: `DESIGN_GATE_MODE` at the top of `scripts/ci/pr-form.mjs`. `"warn"` (tonight) annotates
a code PR that has no Design Gate; `"error"` fails it. Flip it together with stop.mjs Gate 6. The
`Bookkeeping-Follow-Up: pending` trailer rule is always an error.
