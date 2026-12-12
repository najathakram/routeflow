# W-1963 C3 handoff (checkpoint, stopped at the usage line)

Branch feat/w1963-c3-credit-lock, from C2 head adae1a085e. Worktree: /Users/maznahamanullah/code/wt/w1963c3.

## Done

- `npm ci --ignore-scripts` ran (exit 0). Packages (pricing/returns/scanning) NOT built yet; `prisma generate` NOT run.
- Read the design (decision-part1/2, _common, lead-held) and the existing code: credit-sites.ts, db-locks.ts (families, POOL_MAX, ROW_LOCK_ORDER comment), orders.service.ts edit tx (~2199 `dl.lockFirst`, `lockEditedOrder`, ~3326 `judgeCreditAt("order.edit")`), at-door tx (~4304).
- NO source or spec file was changed. Nothing written for any C3 item.

## Left (against the C3 list)

1. Write the failing tests first and capture RED to /private/tmp/claude-501/s/537429944910/scratchpad/c3/red.log (no RED evidence exists yet):
   - apps/api/src/orders/orders.credit-race.db.spec.ts (5 named cases; model on existing _race_.db.spec.ts)
   - sa218-lock-order.db.spec.ts: "customer-credit sits after order-merge and before payment-ref"
   - order-lock-callers.guard.spec.ts: classify the new sites
   - invoices/credit-exposure.spec.ts: "an order delivered and invoiced between the two reads is counted once, never dropped"
   - re-dispatch test: grep orders.deliver-credit-gate.spec for "re-dispatch"; add only if absent
2. db-locks.ts: add `customer-credit` to LOCK_FAMILIES, POOL_MAX 4, wait 5 s; update the lock-order constant/comment (invoice-first-sale -> order-merge -> customer-credit -> payment-ref -> counter-tender -> counter-close -> rows) and header comment. Check db-locks.spec.ts family list (~line 120) and any census that lists families.
3. credit-sites.ts / credit-limit-guard.ts: helper that takes the lock only when resolved mode is block AND the customer has a limit (zero extra queries otherwise; pin it). Coded retryable 503 on LockTimeoutError, nothing saved.
4. Wire: xact lock first in the tx for order create and order edit (READ COMMITTED), judge on the same tx, then write. Session lock around the attempt loop before the tx for draft promotion and invoice send (Serializable; see credit-notes.service.ts:888 shape). Line swaps only in orders.service.ts (at cap 4537) and invoices.service.ts. Never thread a tx into updateOrderItems; no in-process lock. Reopen only if already a site (it is not in CREDIT_SITES; skip, C4).
5. Stale key: in the locked edit, after lockEditedOrder, re-read the order's customer; if changed, the existing retryable conflict.
6. credit-exposure.ts fix (a): read open orders first, then invoices, count an order once if in both; pure-core unit test.
7. Checks, scoped tsconfig (copy scratchpad/w1963chain/tsconfig.c1b.json), ratchet, new-clones, prettier, eslint; commit `feat(api): customer-credit lock and in-write credit judge (W-1963 C3)` with Design-Gate trailer; PR body at /Users/maznahamanullah/code/wt/w1963c3.pr.md modelled on w1963c2.pr.md (line 1: `HOLD: after C2 (#5492), C1b (#5488) and C1a (#5483); stacked on C2's branch`).

## Pinned-assertion changes so far

None.

## Open guesses

1. The edit-site lock should go before/with `dl.lockFirst` (which already takes an advisory lock for the lock class); confirm customer-credit sits after order-merge there.
2. The at-door site (order.atDoorChange) is also a READ COMMITTED take site; "five sites" probably = create, edit, at-door, promote, invoice send.
3. A db-locks.spec.ts family-list pin probably needs the new family added (BEFORE: no customer-credit; AFTER: includes it).
