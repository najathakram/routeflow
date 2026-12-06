// The tree a beta builds is the PR's merge result (refs/pull/N/merge), the same commit CI tests, not its bare head:
// a head older than a fix on master (e.g. the api build heap) would otherwise fail local:up for a reason that is not the PR's.
/** git(args) -> { status, stdout }. Returns { sha, kind }: "merge", or "head" when the PR has no merge ref (a conflict). */
export function mergeCommit({ n, head }, git) {
  if (git(["fetch", "-q", "origin", `refs/pull/${Number(n)}/merge`]).status !== 0)
    return { sha: head, kind: "head" };
  const sha = git(["rev-parse", "FETCH_HEAD"]).stdout.trim();
  // GitHub rebuilds the merge ref lazily: one made from an older head would test code the PR no longer has.
  const parent2 = git(["rev-parse", `${sha}^2`]);
  if (parent2.status !== 0 || parent2.stdout.trim() !== head)
    throw new Error(
      `merge ref for #${n} is stale (second parent ${parent2.stdout.trim().slice(0, 10)} is not head ${head.slice(0, 10)})`,
    );
  return { sha, kind: "merge" };
}
