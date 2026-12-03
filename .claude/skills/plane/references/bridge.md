# plane-bridge.mjs — exit codes (SA-AIOS-22)

`plane-bridge.mjs` is the bridge between RouteFlow and the local Plane CE (AI OS 2.2; `npm run plane:bridge`). Its verbs are `<status|push|regen>`, and `--help` prints the same table.

| Exit | Meaning |
| --- | --- |
| 0 | Ok, or skipped because there is no token file (`status`, dry runs, `--check`): one `Plane bridge: skipped (no token file)` line. |
| 1 | Conflict, duplicate, forbidden hit, regen drift or error. |
| 2 | Bad invocation or refused. `push --apply` and in-place `regen` without a token file print `refused — token file missing or empty: <path>`. |
| 4 | `push --apply` deferred writes because of `--max-writes`: a partial apply. The same code as `plane-apply.mjs`. |

Exit 1 wins over 4.

How a caller sees a partial apply:

- The stdout line ends `· deferred N (raise --max-writes)`.
- The runs ledger record carries `exit: 4` and `counts.deferred`.

Re-run with a larger `--max-writes`. A re-run is idempotent: written items are no-ops.

A dry run never exits 4. It prints `needs --max-writes N` instead.
