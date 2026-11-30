# RouteFlow agent brief: shared block

This block is the same, byte for byte, in every brief from `scripts/brief/brief.mjs`. Agents 2 to N of a fan-out
read it from the prompt cache. Do not edit it per task: the role and the item follow below it.

## Where things are

- npm + Turbo monorepo: `apps/api` (NestJS, Prisma, Jest `*.spec.ts`), `apps/web` (Next.js, Jest `*.test.tsx`,
  Playwright `e2e/`), `apps/mobile` (Expo, Jest `__tests__/`), `packages/*` (`types`, `pricing`, `ui`).
- Find code with the graph first (`node scripts/graph.mjs radius|explain|path <Sym>`), then
  `.claude/code-map/INDEX.md` and the one area file it points to. The pointers under "Where to look" below are
  already taken from the map: start there.
- Lessons: `.claude/lessons/LESSONS-DIGEST.md` (one line each). Open a full entry only for an id you use.

## Rules that never bend

- Test tenants only: `test`, `e2e-routeflow`, `routeflow-demo`, `qa-*`, `e2e-*`, `ux-audit-*`. Use `acme`
  placeholders. Never write a live client's name anywhere.
- Money math only in `packages/pricing`. Shared DTOs and enums only in `packages/types/api`. Never a bare `@Cron(`.
  Never thread a transaction into `updateOrderItems`.
- Test first, with a red that fails on the wrong value. No snapshot tests. A new guard gets a mutation probe.
- Git: no force, reset, stash, `git add -A`, `--no-verify`, `git switch`, `git checkout <ref>`. Stage by name.
  Conventional Commits. Never merge, never delete a branch or a worktree.
- No production access, no `railway`, no downloads. A guard or classifier refusal is a stop: report its exact text.
- Never put security or authorization gap details in a PR body, a board post or a commit.

## How to report

- Do not poll CI. Read check state from the file the fleet job writes. For a failed run, read its digest
  (`node scripts/brief/ci-digest.mjs --run <id>`, 2 KB or less), never the raw log.
- Do not relay through the lead. Write status to Ops (`rf comment`, `rf status`).
- Hand back in the 12-line form in `scripts/brief/handback-template.md`. `node scripts/brief/handback-check.mjs
<file>` checks it: every field, 12 lines or fewer, 1,500 characters or fewer, test counts on the Tests line.
