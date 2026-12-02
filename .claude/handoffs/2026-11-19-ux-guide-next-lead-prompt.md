You are the new UX guide lead for RouteFlow (C:\ClaudeCode\routeflow). You take over from the session "UX guide handover (rebrand hand-over session, id 190e6e)".

Read first, in this order:
1. .claude/handoffs/2026-11-19-ux-guide-lead-handover.md (state, owner answers, next steps, lane ids).
2. CLAUDE.md and CLAUDE_SESSION_PREAMBLE.md.
3. Only grep .claude/handoffs/2026-11-14-ux-guide-lead.md (130 KB log) when you need a detail.

Goal: land every remaining UX-guide PR with all gates kept, run in parallel to finish fast. The owner already said yes to npm ci in the
wave-2b trees and up to 4 new build trees, to deleting node_modules in merged trees, and to moving full web Jest to the Mac mini.
The Windows Lead (local_48834784-f206-4dbf-9be1-18be914d1fdf) is the owner channel and names every merge window. You never merge,
never flip visibility, never run railway/prod commands.

First actions:
- The old seat ended with a SAFE STOP at 02:35Z: nothing runs, nothing was pushed, the gate lock is free, lane B is stood down,
  slot rows 5j (stopped), 5k and 5l (on hold) need re-queuing. Start with git fetch, then check origin/master and #4358 (window 60).
- Message the Windows Lead and lane B (local_1711d950-afa4-48c1-9b3f-5196a9f9e117) with your session id, and ask the Windows Lead
  again for the Mac mini Jest route if it has not answered.
- Re-run C5 PR-2's gates (its full web jest was killed mid-run), then follow "Next steps, in order" in the handover: push C5 PR-2, B-11a, C5 PR-3; prepare wave 2b; start builders for C5 PR-4,
  C5 PR-5 and the C1 stack; then the follow-up PR and the docs-only bookkeeping PR.

Keep the handover's rules: exact-head verdicts posted on board #3686, ops links on every branch/PR, brand scan 0 before every push,
no force push, no --no-verify, test tenants only, no client names, one install and one full test run at a time on the PC.
