# Beta pipeline

A UI PR gets one BETA line per head, built by code (`post.mjs`), counted by `scripts/fleet/gate-delta.jq`.

## Writing your capture rows

Put one fenced block in the PR body. Rows run at 1440, 768 and 390 px on the `e2e-routeflow` test tenant:

    ```beta-captures
    [{"name":"edit-review","path":"/invoices/{seed.invoice.issued}/edit",
      "steps":[{"click":{"role":"button","name":"Review changes"}},{"waitFor":{"text":"What changes"}}]}]
    ```

- Steps: `goto "/p"`, `click {role,name}`, `fill {label,value}`, `waitFor {text}` or `waitFor {role,name}` (exactly one shape; visible elements only), `press "Key"`. Nothing else.
- Optional `"expect":[{"method":"GET","path":"/api/v1/products/barcode/","status":404}]` (max 3): a designed 4xx/5xx the row exercises. A response matching method, path prefix and exact status is not a failure (nor its console line); it must arrive at least once or the row fails. Any other 4xx/5xx still fails.
- `{seed.*}` tokens are stable keys in `scripts/beta/seed-map.json` (path, search value, matching field). `searchParam:false` lists without `search` (the PO list has none); `purchaseOrder.receivable` is the SENT, nothing-received fixture PO. Ids are DB-generated, so after `local:seed` `seed-resolve.mjs` looks each key up through the local API as the e2e test user (localhost only, `assertTestTenant`). An unknown key is refused; a key that does not resolve fails the tick and names the key. `BETA_SEED_MAP` overrides the file.
- `"login": "pastdue"` on a row signs that row in to the `e2e-pastdue` workspace (same `BETA_LOGIN_USER`/`BETA_LOGIN_PASS`, the `e2e_admin` that `e2e-seed.js` also creates there) instead of the default one; any other value is refused naming the row. `e2e-pastdue` is a manual-invoice business past due 3 days with one open `RF-E2E-PASTDUE-001` invoice, so the W-1812 payment-due banner shows on `/dashboard` (no Stripe ids, so the second "Pay $X" button, which needs a Stripe hosted-invoice URL, does not render).
- At most 15 rows. A UI PR with no block is labelled `beta-rows-missing` and not queued.
- A console error, a 4xx/5xx or a step timeout is a FAIL before any model call.

Run: `node scripts/beta/queue.mjs ensure-labels` once; then a host runs `node scripts/beta/run-next.mjs --host <mac-mini|r2-a>`.
Host env: `BETA_LOGIN_USER`, `BETA_LOGIN_PASS` (`e2e_admin`, made by `apps/api/scripts/e2e-seed.js`, which the tick runs after `local:seed`: `local:seed` alone seeds only the `test` tenant). `BETA_LOGIN_TENANT` is the Workspace ID the runner types on the login page (the runner uses `BETA_LOGIN_TENANT` if set, else the tick's spec slug, which `run-next.mjs` fixes at `e2e-routeflow`, the tenant `e2e-seed.js` makes; `DEFAULT_LOGIN_TENANT` in `capture.mjs` is the same value and applies only if both are empty); it must be an approved test tenant (`assertTestTenant`) or the run is refused before the browser starts, and it is also sent as `x-tenant-slug`. A setup failure writes its first error line (credentials masked) to `flow.log`. The MacBook is refused in code.
Dry run: `run-next.mjs --host <h> --dry-run --pr <N>` prints the would-be comment and posts nothing. A PR that already has a BETA PASS is carried; add `--no-carry` (dry runs only) to seed, resolve and capture for real.

Build source: a tick builds `refs/pull/N/merge` (the merge result CI tests), not the bare head, so a head older than a fix on master still builds. The BETA line keeps `#N at <head>` (the gate matches on it) and adds `· merge <sha10>` after the viewports (`merge none` when the PR has no merge ref and the head was built). A merge ref whose second parent is not the head is stale and the tick re-queues. `runs.jsonl` records `built` and `builtSha`.
