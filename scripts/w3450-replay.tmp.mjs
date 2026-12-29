// Throwaway (W-3450 part 3): runs ci-related.mjs on past changes. Removed again before review.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
const [, , part, tools] = process.argv;
const cases = JSON.parse(readFileSync(`${tools}/scripts/w3450-cases.tmp.json`, "utf8"));
const git = (...a) => spawnSync("git", a, { encoding: "utf8" });
mkdirSync(`${tools}/out`, { recursive: true });
for (const [i, c] of cases.entries()) {
  if (i % 8 !== Number(part)) continue;
  for (const s of [c.base, c.head]) if (git("cat-file", "-e", s).status) git("fetch", "-q", "origin", s);
  const co = git("checkout", "-qf", "--detach", c.base);
  const mg = git("-c", "user.name=ci", "-c", "user.email=ci@routeflow.invalid", "merge", "-q", "--no-ff", "--no-edit", c.head);
  const t = Date.now();
  const r = spawnSync(process.execPath, [`${tools}/scripts/ci-related.mjs`, "--root", process.cwd(), "--base", c.base, "--json"], { encoding: "utf8", maxBuffer: 1 << 28 });
  const files = git("diff", "--name-only", c.base, "HEAD").stdout.split("\n").filter(Boolean);
  const out = { ...c, co: co.status, mg: mg.status, s: (Date.now() - t) / 1000, status: r.status, err: r.stderr.slice(-600), files };
  if (r.status === 0) out.result = JSON.parse(r.stdout.trim().split("\n").at(-1));
  writeFileSync(`${tools}/out/${c.id}.json`, JSON.stringify(out));
  console.log(c.id, co.status, mg.status, r.status, out.s, out.err.slice(0, 200));
}
