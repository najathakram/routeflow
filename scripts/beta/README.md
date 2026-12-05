# Beta pipeline

A UI PR gets one BETA line per head, built by code (`post.mjs`), counted by `scripts/fleet/gate-delta.jq`.

## Writing your capture rows

Put one fenced block in the PR body. Rows run at 1440, 768 and 390 px on the `e2e-routeflow` test tenant:

    ```beta-captures
    [{"name":"edit-review","path":"/invoices/{seed.invoice.issued}/edit",
      "steps":[{"click":{"role":"button","name":"Review changes"}},{"waitFor":{"text":"What changes"}}]}]
    ```

- Steps: `goto "/p"`, `click {role,name}`, `fill {label,value}`, `waitFor {text}`, `press "Key"`. Nothing else.
- `{seed.*}` tokens come from the host's `local-assets/beta/seed-map.json`; an unknown token is refused.
- At most 15 rows. A UI PR with no block is labelled `beta-rows-missing` and not queued.
- A console error, a 4xx/5xx or a step timeout is a FAIL before any model call.

Run: `node scripts/beta/queue.mjs ensure-labels` once; then a host runs `node scripts/beta/run-next.mjs --host <mac-mini|r2-a>`.
Host env: `BETA_LOGIN_USER`, `BETA_LOGIN_PASS` (the local seed's test admin). The MacBook is refused in code.
