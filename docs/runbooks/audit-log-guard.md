# AuditLog guard (W-2006)

Not in force yet. From the PR-2 database sitting on, the database refuses every change, delete and truncate
on `AuditLog`, with one exception: the working
details (`meta`) of the counter pickup's work row (action `PICKUP_COMPLETE_CLAIM`, in code
`PICKUP_CLAIM_ACTION`). Everything else on that row (business, person, order, action, IP, time) is locked,
and the row cannot be deleted. The rule lives in one function, `audit_log_append_only`, in the migration
`20261213120000_audit_log_append_only` (PR-2). Until that sitting nothing is locked: PR-1 only stops the wipe
tools from deleting audit rows and keeps the pickup work rows off the back office lists. The decision record is
the W-2006 architect-panel ruling of 2026-12-12, kept by the PC lead outside the repo.

This page is for the PC lead. It covers the database sitting, the way back, and the steps for a request to
delete personal data. Nothing here may be run against production by anyone else.

## The sitting

**Before, read-only, at a quiet hour. Any "no" means wait.**

1. A fresh backup is done (`backup-production.mjs`), and no other migration folder is pending.
2. `SHOW server_version` is 11 or higher; `SHOW deadlock_timeout` is 1s. If it is longer, do not start near a vacuum.
3. No trigger on the table yet: `SELECT tgname FROM pg_trigger WHERE tgrelid = '"AuditLog"'::regclass AND NOT tgisinternal` returns 0 rows.
4. Nobody is in the way, vacuum and analyze included. Run it three times, a few seconds apart; no row may be older than 1 s:
   `SELECT l.pid, l.mode, a.backend_type, now() - a.xact_start AS age FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE l.relation = '"AuditLog"'::regclass AND l.mode <> 'AccessShareLock'`

**Run:** `railway run --service postgres node apps/api/scripts/prod-migrate.mjs`, then the drift gate must exit 0.

**After:** the read of check 3, with `tgenabled` added, shows three rows, all `O`. On the `test` tenant: one UPDATE
of an ordinary row inside `BEGIN` and `ROLLBACK` is refused, then one real counter pickup with a payment and a
same-key retry. Only now may anyone say the sales line.

**If it stops on the lock wait:** nothing was installed. Mark it with `apps/api/scripts/prod-migrate-resolve.mjs`
(needs an owner yes), repeat check 4, run again. After two stops, pick another hour.

Why a 2 s lock wait: Postgres cancels an automatic vacuum that is in the way after 1 s by default, so a 1 s wait
can give up at that same moment. While we wait, every audit write waits behind us, and an API transaction stops at
5 s unless it asks for more: 2 s leaves it 3.

## Rollback

- **API:** any version, any time, no database step. If PR-1 is undone while the guard is on, only the old wipe tools are affected, and no audit row is lost.
- **Pickups fail with "append-only":** the PC lead runs `BEGIN; SET LOCAL lock_timeout = '2s'; ALTER TABLE "AuditLog" DISABLE TRIGGER "AuditLog_no_update"; COMMIT;`. Seconds, no data. Deletes stay blocked. The sales line pauses until it is on again.
- **Remove it for good:** a new migration that drops the three triggers and the function. Dropping also makes readers wait, so use a quiet hour.

## Erase steps for a deletion request

The Privacy page says a business can ask us to delete its data, by hand, with a reply in 30 days
(`apps/web/app/(marketing)/privacy/page.tsx`). It also says the law may make us keep some records. The fresh-start
tool does not complete such a request: it keeps the audit history.

1. **Who:** the owner approves each request in writing, after the sender's identity is checked and the owner has said what the law makes us keep. The PC lead runs it in a database sitting, after a fresh backup.
2. **What is blanked. The row always stays,** because other screens read it.

| Column                                      | A whole business leaves                                                                        | One person asks                                                                          |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `ip`                                        | NULL                                                                                           | NULL on that person's rows (`userId`)                                                    |
| `meta`                                      | NULL                                                                                           | only the exact name, email, phone or address becomes `"[erased]"`; every other key stays |
| `userId`, `impersonatedBy`                  | stay: an id names nobody once the User row itself is erased, which is part of the same request | same                                                                                     |
| `action`, `entityId`                        | stay, unless the text itself holds the personal value                                          | same                                                                                     |
| `id`, `tenantId`, `entityType`, `createdAt` | stay                                                                                           | stay                                                                                     |

3. **Dry run:** count the rows and read the list. For a person, search the full value only, never part of a name.
4. **One transaction:** `SET LOCAL lock_timeout = '2s'`; `ALTER TABLE "AuditLog" DISABLE TRIGGER "AuditLog_no_update"`; the UPDATE; the record row (step 5); `ALTER TABLE "AuditLog" ENABLE TRIGGER "AuditLog_no_update"`; COMMIT. No other session ever sees the guard off: audit writes wait until the commit, and a failure puts everything back. Above about 20,000 rows, do it in batches, each its own transaction.
5. **How it is recorded:** one new audit row, action `audit.personal_data_erased`, entity `tenant`, `meta` with the number of rows, the columns, the request reference, who approved and who ran it. Never the erased values.
6. **After:** three triggers, all `O`; search again, 0 hits; reply to the sender, saying that backups age out as the Privacy page says. After any later restore, repeat every erase made since that backup.
