#!/usr/bin/env bash
# gate-delta-test.sh [filter-file]   Tests gate-delta.jq with fixtures embedded in the filter, run through gojq
# (gh api rate_limit --jq; the filter ignores that input). No jq binary needed. Read-only, one cheap API call.
# [filter-file] defaults to gate-delta.jq next to this script; pass gate.jq (the original) to see the red run.
set -u
D=$(cd "$(dirname "$0")" && pwd)
F=${1:-$D/gate-delta.jq}
SRC=$(cat "$F")
case "$SRC" in
  "def gate:"*|*$'\n'"def gate:"*) DEF=$(printf '%s\n' "$SRC" | sed '$d') ;;          # drop the trailing call
  *) DEF="def gate: $SRC;" ;;                                                       # a raw expression (original gate.jq)
esac
TEST=$(cat <<'JQ'
def sha($c): [range(40) | $c] | add;
def pr($n; $h; $cm): {number: $n, headRefOid: $h, statusCheckRollup: [], comments: $cm};
def c($t; $b): {createdAt: $t, body: $b};
def run($con; $t): {name: "pr-form", conclusion: $con, startedAt: $t};
def verdict($r; $res; $h; $t): c($t; "VERDICT R-\($r) · \($res) at \($h[0:10]) · note");
def beta($n; $h; $t): c($t; "BETA · #\($n) at \($h[0:10]) · PASS");
def dc($n; $o; $nw; $t; $end): c($t; "DELTA-CHECK \($n) \($o) -> \($nw) \($end)\ncheck 1 ...");
def want($name; $got; $w): (if $got == $w then "PASS" else "FAIL" end) + " \($name): " + $got + (if $got == $w then "" else "   (wanted: " + $w + ")" end);
sha("a") as $A | sha("b") as $B | sha("c") as $C | sha("d") as $D
| [
  want("1 old->head chain: verdict and beta carry (v=1 beta=1 dc=1)";
    pr(7; $B; [verdict(1; "PASS"; $A; "t1"), beta(7; $A; "t2"), dc(7; $A; $B; "t3"; "CLEAN")]) | gate;
    "#7 \($B[0:10]) open= red=0 v=1 beta=1 dc=1"),
  want("2 no chain: nothing carries (v=0 beta=0)";
    pr(7; $B; [verdict(1; "PASS"; $A; "t1"), beta(7; $A; "t2")]) | gate;
    "#7 \($B[0:10]) open= red=0 v=0 beta=0"),
  want("3 two hops A->B->C (v=2 beta=1 dc=2)";
    pr(7; $C; [verdict(1; "PASS"; $A; "t1"), verdict(2; "PASS"; $B; "t1"), beta(7; $A; "t2"), dc(7; $A; $B; "t3"; "CLEAN"), dc(7; $B; $C; "t4"; "CLEAN")]) | gate;
    "#7 \($C[0:10]) open= red=0 v=2 beta=1 dc=2"),
  want("4 broken chain (A->B only, head C): nothing carries";
    pr(7; $C; [verdict(1; "PASS"; $A; "t1"), beta(7; $A; "t2"), dc(7; $A; $B; "t3"; "CLEAN")]) | gate;
    "#7 \($C[0:10]) open= red=0 v=0 beta=0"),
  want("5a newer FAIL at the head beats an older PASS at the old head (v=0)";
    pr(7; $B; [verdict(1; "PASS"; $A; "t1"), dc(7; $A; $B; "t2"; "CLEAN"), verdict(1; "FAIL"; $B; "t3")]) | gate;
    "#7 \($B[0:10]) open= red=0 v=0 beta=0 dc=1"),
  want("5b newer PASS at the head beats an older FAIL at the old head (v=1)";
    pr(7; $B; [verdict(1; "FAIL"; $A; "t1"), dc(7; $A; $B; "t2"; "CLEAN"), verdict(1; "PASS"; $B; "t3")]) | gate;
    "#7 \($B[0:10]) open= red=0 v=1 beta=0 dc=1"),
  want("6 a DELTA-CHECK for another PR number is ignored";
    pr(7; $B; [verdict(1; "PASS"; $A; "t1"), dc(8; $A; $B; "t2"; "CLEAN")]) | gate;
    "#7 \($B[0:10]) open= red=0 v=0 beta=0"),
  want("7 a NEEDS-READ line is not an edge";
    pr(7; $B; [verdict(1; "PASS"; $A; "t1"), beta(7; $A; "t2"), dc(7; $A; $B; "t3"; "NEEDS-READ")]) | gate;
    "#7 \($B[0:10]) open= red=0 v=0 beta=0"),
  want("8 beta at an old head counts through the chain (beta=1, v=0)";
    pr(7; $B; [beta(7; $A; "t1"), dc(7; $A; $B; "t2"; "CLEAN")]) | gate;
    "#7 \($B[0:10]) open= red=0 v=0 beta=1 dc=1"),
  want("9 edge pointing the wrong way (B->A, head B) carries nothing";
    pr(7; $B; [verdict(1; "PASS"; $A; "t1"), dc(7; $B; $A; "t2"; "CLEAN")]) | gate;
    "#7 \($B[0:10]) open= red=0 v=0 beta=0"),
  want("10 hash prefix in the line is not enough: the line must be a first line (body 2nd line ignored)";
    pr(7; $B; [verdict(1; "PASS"; $A; "t1"), c("t2"; "note\nDELTA-CHECK 7 \($A) -> \($B) CLEAN")]) | gate;
    "#7 \($B[0:10]) open= red=0 v=0 beta=0"),
  want("11 a short sha in the edge is not an edge";
    pr(7; $B; [verdict(1; "PASS"; $A; "t1"), dc(7; $A[0:10]; $B; "t2"; "CLEAN")]) | gate;
    "#7 \($B[0:10]) open= red=0 v=0 beta=0"),
  want("12 a cycle in the edges still terminates (A->B, B->A, head B, v=1)";
    pr(7; $B; [verdict(1; "PASS"; $A; "t1"), dc(7; $A; $B; "t2"; "CLEAN"), dc(7; $B; $A; "t3"; "CLEAN")]) | gate;
    "#7 \($B[0:10]) open= red=0 v=1 beta=0 dc=1"),
  want("13 head verdicts and no DELTA comments are unchanged (v=1 beta=1, no dc)";
    pr(7; $B; [verdict(1; "PASS"; $B; "t1"), beta(7; $B; "t2")]) | gate;
    "#7 \($B[0:10]) open= red=0 v=1 beta=1"),
  want("14 an older FAILURE under a newer SUCCESS of the same check is not red";
    pr(7; $B; []) + {statusCheckRollup: [run("SUCCESS"; "t2"), run("FAILURE"; "t1")]} | gate;
    "#7 \($B[0:10]) open= red=0 v=0 beta=0"),
  want("15 an older SUCCESS under a newer FAILURE of the same check is red";
    pr(7; $B; []) + {statusCheckRollup: [run("FAILURE"; "t2"), run("SUCCESS"; "t1")]} | gate;
    "#7 \($B[0:10]) open= red=1 v=0 beta=0"),
  want("16 the same check name in two workflows is two checks: an older red in one stays red";
    pr(7; $B; []) + {statusCheckRollup: [run("SUCCESS"; "t2") + {workflowName: "CI"}, run("FAILURE"; "t1") + {workflowName: "Replay"}]} | gate;
    "#7 \($B[0:10]) open= red=1 v=0 beta=0"),
  want("17 status checks (no workflow name) still group by context: an older red under a newer green is not red";
    pr(7; $B; []) + {statusCheckRollup: [{context: "deploy", state: "SUCCESS", createdAt: "t2"}, {context: "deploy", state: "FAILURE", createdAt: "t1"}]} | gate;
    "#7 \($B[0:10]) open= red=0 v=0 beta=0")
] | .[]
JQ
)
OUT=$(gh api rate_limit --jq "$DEF
$TEST" 2>&1)
printf '%s\n' "$OUT"
P=$(printf '%s\n' "$OUT" | grep -c '^PASS'); X=$(printf '%s\n' "$OUT" | grep -c '^FAIL')
echo "gate tests ($F): PASS=$P FAIL=$X"
[ "$X" -eq 0 ] && [ "$P" -gt 0 ]
