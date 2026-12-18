# Beta pipeline

A UI PR gets one BETA line per head, built by code (`post.mjs`), counted by `scripts/fleet/gate-delta.jq`.

## Writing your capture rows

Put one fenced block in the PR body. Rows run at 1440, 768 and 390 px on the `e2e-routeflow` test tenant:

    ```beta-captures
    [{"name":"edit-review","path":"/invoices/{seed.invoice.issued}/edit",
      "steps":[{"click":{"role":"button","name":"Review changes"}},{"waitFor":{"text":"What changes"}}]}]
    ```

- Steps: `goto "/p"`, `click {role,name}`, `fill {label,value}`, `select {label,value}` (a native dropdown: option value or visible label), `waitFor {text}` or `waitFor {role,name}` (exactly one shape; visible elements only), `press "Key"`. Nothing else.
- Optional `"expect":[{"method":"GET","path":"/api/v1/products/barcode/","status":404}]` (max 3): a designed 4xx/5xx the row exercises. A response matching method, path prefix and exact status is not a failure (nor its console line); it must arrive at least once or the row fails. Any other 4xx/5xx still fails.
- `{seed.*}` tokens are stable keys in `scripts/beta/seed-map.json` (path, search value, matching field). `searchParam:false` lists without `search` (the PO list has none); `purchaseOrder.receivable` is the SENT, nothing-received fixture PO. Ids are DB-generated, so after `local:seed` `seed-resolve.mjs` looks each key up through the local API as the e2e test user (localhost only, `assertTestTenant`). An unknown key is refused; a key that does not resolve fails the tick and names the key. `BETA_SEED_MAP` overrides the file.
- `"login": "pastdue"` on a row signs that row in to the `e2e-pastdue` workspace (same `BETA_LOGIN_USER`/`BETA_LOGIN_PASS`, the `e2e_admin` that `e2e-seed.js` also creates there) instead of the default one; any other value is refused naming the row. `e2e-pastdue` is a manual-invoice business past due 3 days with one open `RF-E2E-PASTDUE-001` invoice, so the W-1812 payment-due banner shows on `/dashboard` (no Stripe ids, so the second "Pay $X" button, which needs a Stripe hosted-invoice URL, does not render).
- Personas (W-2348): `BETA_LOGINS` in `config.mjs` is a persona map. `"login": "pricingOff"` signs a row in as the seeded `e2e_pricing_off` operator (a default operator with the PRICING group turned off) in `e2e-routeflow`, not as `e2e_admin`; each row and width gets a fresh browser context, so a persona never reuses the admin session. To add a persona: seed the user and a dummy password const in `apps/api/scripts/e2e-seed.js` (`e2e-routeflow` or another approved test tenant), then add one entry `name: { tenant, user, passConst }`, where `passConst` is the NAME of that const. The harness reads the password from the seed at run time (`readSeedConst` in `capture.mjs`; a missing or empty const refuses the tick before the browser starts), so no password is written in the harness. An entry with only `tenant` signs in as the default admin, as `pastdue` does.
- Rows run at each width in turn (1440, then 768, then 390) against one seeded stack, so a row that writes must leave the data as it found it: for example, record something and undo it in the same row. Otherwise the next width finds the data already changed.
- At most 15 rows. A UI PR with no block is labelled `beta-rows-missing` and not queued.
- A console error, a 4xx/5xx or a step timeout is a FAIL before any model call.

Run: `node scripts/beta/queue.mjs ensure-labels` once; then a host runs `node scripts/beta/run-next.mjs --host <mac-mini|r2-a>`.

- Per-run cleanup (`harness-state.mjs`, through the local API as the e2e test user, `assertTestTenant`): after the seed, `begin` records the parked drafts already there; in the tick's `finally`, `end` deletes the ones that appeared since (this run's, the "N parked drafts" pill) and nothing else. The record is `harness-state.json` in the run's out dir, tagged `beta-<PR>-<head10>`. A failure is logged and never fails the tick.
- `{seed.product.restricted}` (the `E2E-FIX-RESTRICTED` product, made by `e2e-seed.js`) is sellable normally. A row that uses the key gets one live federal selling restriction on it for that run (reason `beta-seed <tag>`), so the row can reach the "Sell anyway" dialog; `end` lifts it, and `begin` first lifts a stale `beta-seed` rule a killed run left.
- `{seed.routeRun.dispatch}` (W-2249) is the `E2E-FIX-RUN-DISPATCH` route run (route `E2E Fixture Dispatch Route`, two stops), for `/routes/{seed.routeRun.dispatch}/dispatch` (that page takes a RouteRun id). Every seed resets it to SCHEDULED, today in the tenant zone, with its two stops PENDING.
- Fixtures are restored each tick: the seed writes the `E2E-FIX-ORD-DELIVERED` / `-ORD-SHIPPED` orders and their invoices back to the seeded values and drops lines a capture added (e2e-routeflow only).
- Opt-in build-cache cap: with `BETA_PRUNE_RESERVED` set (digits + b/kb/mb/gb, e.g. `4gb`) each tick runs `docker builder prune -f --reserved-space <v>` (`--keep-storage` on an older Docker) after `local:down`. Unset: nothing runs. A prune failure is logged, never fails the tick.
- Opt-in serial image build: with `BETA_SERIAL_BUILD=1` the tick builds `api`, `migrate`, `web` one at a time (`node scripts/local-env.mjs --build-sha -- "docker compose --profile app build <svc>"`) before `local:up`, so its `up --build` hits the cache. `COMPOSE_PARALLEL_LIMIT=1` does not serialize `docker compose build`. Unset: unchanged; any other value is refused and logged; a failed build fails the tick like `local:up`.

Host env: `BETA_LOGIN_USER`, `BETA_LOGIN_PASS` (`e2e_admin`, made by `apps/api/scripts/e2e-seed.js`, which the tick runs after `local:seed`: `local:seed` alone seeds only the `test` tenant). `BETA_LOGIN_TENANT` is the Workspace ID the runner types on the login page (the runner uses `BETA_LOGIN_TENANT` if set, else the tick's spec slug, which `run-next.mjs` fixes at `e2e-routeflow`, the tenant `e2e-seed.js` makes; `DEFAULT_LOGIN_TENANT` in `capture.mjs` is the same value and applies only if both are empty); it must be an approved test tenant (`assertTestTenant`) or the run is refused before the browser starts, and it is also sent as `x-tenant-slug`. A setup failure writes its first error line (credentials masked) to `flow.log`. The MacBook is refused in code.
Dry run: `run-next.mjs --host <h> --dry-run --pr <N>` prints the would-be comment and posts nothing. A PR that already has a BETA PASS is carried; add `--no-carry` (dry runs only) to seed, resolve and capture for real.

Build source: a tick builds `refs/pull/N/merge` (the merge result CI tests), not the bare head, so a head older than a fix on master still builds. The BETA line keeps `#N at <head>` (the gate matches on it) and adds `· merge <sha10>` after the viewports (`merge none` when the PR has no merge ref and the head was built). A merge ref whose second parent is not the head is stale and the tick re-queues. `runs.jsonl` records `built` and `builtSha`.
