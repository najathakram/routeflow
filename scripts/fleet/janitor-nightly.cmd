@echo off
rem Nightly cleanup (owner 2026-12-07 "Yes, do all 6", rule 9). It clears build caches and node_modules only in worktrees idle more than 24 h.
rem It runs from a dedicated tree kept at origin/master. Logs go to local-assets\janitor-nightly.log (one line per path) and janitor-nightly.out (the run output).
rem Tracked copy (W-1955). The Windows task "RouteFlow Janitor Nightly" runs local-assets\janitor-nightly.cmd; keep the two identical.
rem The task starts in C:\WINDOWS\system32, which is no git repository: janitor.mjs asks git for the worktree list from its
rem working directory and refused to run every night from 12-07 to 12-11. cd into the runner tree first.
set T=C:\ClaudeCode\wt\janitor-runner
set LA=C:\ClaudeCode\routeflow\local-assets
cd /d %T% || (echo ==== %DATE% %TIME% cd %T% failed >> %LA%\janitor-nightly.out & exit /b 1)
git fetch -q origin master
git checkout -q --detach origin/master
echo ==== %DATE% %TIME% >> %LA%\janitor-nightly.out
node scripts\janitor.mjs --nightly --apply --log %LA%\janitor-nightly.log >> %LA%\janitor-nightly.out 2>&1
set RC=%ERRORLEVEL%
echo exit %RC% >> %LA%\janitor-nightly.out
exit /b %RC%
