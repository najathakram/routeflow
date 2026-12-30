# gate-delta.jq: gate.jq plus the DELTA-CHECK chain rule.
# Run:  gh pr view <N> -R najathakram/routeflow --json number,headRefOid,statusCheckRollup,comments --jq "$(cat gate-delta.jq)"
# Output line: "#N <head10> open=<pending checks> red=<n> v=<n> beta=<n>" (+ " dc=<n>" when a chain carries older heads).
#
# A VERDICT or BETA line at an OLD head counts at the current head ONLY through an unbroken chain of
#   DELTA-CHECK <PR> <old-40-sha> -> <new-40-sha> CLEAN
# comments (first line, PR number equal to this PR) that ends at headRefOid. Heads in the chain: the current head, plus
# every head from which following the edges old -> new reaches the current head. A broken link, an edge for another PR,
# a line that does not end in CLEAN (NEEDS-READ), or an edge pointing the wrong way adds nothing.
# v counts DISTINCT READERS (the name after the R-id) among PASSes; two R-ids from one reader count once (#4962, 12-05).
# Verdicts keep "newest per R-id": a newer FAIL (at any valid head) beats an older PASS. With no DELTA-CHECK comments the
# output is byte-identical to gate.jq, except that red= counts only the latest run per workflow and check name
# (W-2536; a status check has no workflow name, so those group by context alone).
# Limit: a DELTA-CHECK comment cannot be authenticated (every comment comes from the same account). The chain proves the
# script was run and said CLEAN; it is not a signature.
# Portable to jq 1.7 and gojq: no `?.field` postfix.
# The last line below calls the filter; gate-delta-test.sh drops that line to test the definition.
def gate:
  . as $x | $x.headRefOid as $h | $x.number as $n
  | [ $x.comments[] | (.body | split("\n")[0])
      | capture("^DELTA-CHECK #?(?<pr>[0-9]+) (?<old>[0-9a-f]{40}) -> (?<new>[0-9a-f]{40}) CLEAN$")?
      | select((.pr | tonumber) == $n) | {old: .old, new: .new} ] as $edges
  | ( [$h]
      | until(
          . as $s
          | [ $edges[] | select(.new as $nw | any($s[]; . == $nw)) | .old ]
          | map(select(. as $o | any($s[]; . == $o) | not)) | length == 0;
          . as $s
          | $s + ( [ $edges[] | select(.new as $nw | any($s[]; . == $nw)) | .old ]
                   | unique | map(select(. as $o | any($s[]; . == $o) | not)) ) )
    ) as $valid
  | ($valid | map(.[0:10]) | join("|")) as $alt
  | "#\($x.number) \($h[0:10]) open=\([$x.statusCheckRollup[]|select((.status // "")=="IN_PROGRESS" or (.status // "")=="QUEUED" or (.state // "")=="PENDING")|(.name // .context)]|join(",")) red=\([$x.statusCheckRollup|group_by([.workflowName, (.name // .context)])[]|max_by(.startedAt // .createdAt // "")|(.conclusion // .state // "")|select(.=="FAILURE" or .=="ERROR" or .=="CANCELLED" or .=="TIMED_OUT")|.]|length) v=\([$x.comments[]|select(.body|test("^VERDICT R-[0-9]+ .* at ("+$alt+")"))|{r:(.body|capture("^VERDICT (?<r>R-[0-9]+)").r),t:.createdAt,p:(.body|split("\n")[0]|test("· PASS")),w:((.body|split("\n")[0]|(capture("^VERDICT R-[0-9]+ · (?<w>[^·]+?) ·")? | .w)) // (.body|capture("^VERDICT (?<r>R-[0-9]+)").r))}]|group_by(.r)|map(max_by(.t))|map(select(.p))|map(.w)|unique|length) beta=\([$x.comments[]|select(.body|test("^BETA · #[0-9]+ at ("+$alt+").* · PASS"))]|length)"
    + (if ($valid | length) > 1 then " dc=\(($valid | length) - 1)" else "" end);
gate
