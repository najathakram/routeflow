#!/usr/bin/env node
// W-3681: the same mixes of a sale's steps played on the code of two trees; prints only what differs.
//   node scripts/old-against-new.mjs --old <tree> --new <tree> [--seed 1] [--mixes 120] [--keep <folder>]
// Both trees are installed, each has its own migrated scratch database: MIX_DB_OLD and MIX_DB_NEW (local only; the
// spec refuses another host). On a shared machine run it through scripts/heavy-slot.mjs: it is one job with two workers.
// The mixes and the rules live in one spec file. It is put into a tree that lacks it, and taken out again.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const SPEC = "src/invoices/correction/sale-mix.db.spec.ts";
const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The first step whose line differs, and what kind of difference it is; null when the two runs agree. */
export function firstDifference(mix, old, now) {
  const at = now.findIndex((line, i) => line !== old[i]);
  if (at < 0) return null;
  const answer = (line) => line.split(" | ")[0];
  const [was, is] = [answer(old[at]), answer(now[at])];
  const step = at === 0 ? { do: "start" } : mix.steps[at - 1];
  const refused = was === "saved" && is !== "saved";
  const papers = (line) => line.split(" | ").slice(1);
  const only = (a, b) => papers(a).filter((p) => !papers(b).includes(p));
  const moved = [...only(old[at], now[at]), ...only(now[at], old[at])].map((p) => p.split(" ")[0]);
  const what = refused ? is : was === is ? [...new Set(moved)].join("+") : `${was} -> ${is}`;
  const key = [refused ? "NEW REFUSALS" : "OTHER AMOUNTS", step.do, step.at ?? "", what].join(
    " | ",
  );
  return {
    key,
    refused,
    at,
    mix: { ...mix, steps: mix.steps.slice(0, at) },
    old: old[at],
    now: now[at],
  };
}

/** Every mix made by leaving something out of `mix`: earlier steps, goods no step names, the payment, the slip. */
export function smaller(mix) {
  const last = mix.steps.length - 1;
  const out = [];
  for (let keep = 0; keep < 2 ** Math.max(last, 0); keep += 1) {
    const steps = mix.steps.filter((_, i) => i === last || keep & (1 << i));
    const named = new Set([...steps.map((s) => s.of), mix.slip?.of]);
    const goods = mix.goods.filter((g) => named.has(g));
    for (const paid of new Set([0, mix.paid]))
      for (const limit of new Set([undefined, mix.limit]))
        for (const g of [goods.length ? goods : mix.goods.slice(0, 1), mix.goods])
          out.push({ ...mix, steps, paid, limit, goods: g });
  }
  return out;
}
const size = (m) =>
  m.steps.length * 10 + m.goods.length + (m.paid ? 1 : 0) + (m.limit ? 1 : 0) + (m.slip ? 1 : 0);

/** The shortest mix per kind of difference. */
export function shortest(found) {
  const best = new Map();
  for (const d of found) {
    const seen = best.get(d.key);
    if (!seen || size(d.mix) < size(seen.mix)) best.set(d.key, { ...d, times: 0 });
  }
  for (const d of found) best.get(d.key).times += 1;
  return [...best.values()];
}

function play(tree, database, out, env) {
  const api = path.join(tree, "apps/api");
  const spec = path.join(api, SPEC);
  const mine = fs.readFileSync(path.join(HERE, "apps/api", SPEC), "utf8");
  const own = fs.existsSync(spec);
  if (own && fs.readFileSync(spec, "utf8") !== mine)
    throw new Error(`${spec} is another version: the mixes would differ`);
  if (!own) fs.writeFileSync(spec, mine);
  const jest = path.join(tree, "node_modules/jest/bin/jest.js");
  const args = [
    jest,
    "-c",
    "jest.db.config.js",
    "--maxWorkers=1",
    "--forceExit",
    "--runTestsByPath",
    SPEC,
  ];
  const vars = {
    ...process.env,
    ...env,
    DATABASE_URL: database,
    RUN_DB_SPECS: "local",
    MIX_OUT: out,
  };
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: api,
      env: vars,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let log = "";
    for (const pipe of [child.stdout, child.stderr]) pipe.on("data", (d) => (log += d));
    child.on("error", reject);
    child.on("close", (code) => {
      if (!own) fs.rmSync(spec);
      if (code !== 0)
        return reject(new Error(`${tree}: jest ended with ${code}\n${log.slice(-3000)}`));
      resolve(
        fs
          .readFileSync(out, "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l)),
      );
    });
  });
}

async function main() {
  const { values: a } = parseArgs({
    options: Object.fromEntries(
      ["old", "new", "seed", "mixes", "keep"].map((k) => [k, { type: "string" }]),
    ),
  });
  const { MIX_DB_OLD, MIX_DB_NEW } = process.env;
  if (!a.old || !a.new || !MIX_DB_OLD || !MIX_DB_NEW)
    throw new Error("needs --old, --new, MIX_DB_OLD and MIX_DB_NEW");
  if (MIX_DB_OLD === MIX_DB_NEW) throw new Error("the two trees need two databases");
  const dir = a.keep
    ? path.resolve(a.keep)
    : fs.mkdtempSync(path.join(os.tmpdir(), "old-against-new-"));
  fs.mkdirSync(dir, { recursive: true });
  const began = Date.now();
  const both = async (tag, env) => {
    const [old, now] = await Promise.all([
      play(path.resolve(a.old), MIX_DB_OLD, path.join(dir, `${tag}-old.jsonl`), env),
      play(path.resolve(a.new), MIX_DB_NEW, path.join(dir, `${tag}-new.jsonl`), env),
    ]);
    if (old.length !== now.length) throw new Error("the two runs played different mixes");
    return {
      now,
      found: old.map((o, i) => firstDifference(o.mix, o.told, now[i].told)).filter(Boolean),
    };
  };
  const seed = a.seed ?? "1";
  const first = await both("all", { MIX_SEED: seed, MIX_COUNT: a.mixes ?? "120" });
  let kinds = shortest(first.found);
  // the smallest of every kind first: a second round of at most 150 mixes
  const tries = [...new Set(kinds.flatMap((d) => smaller(d.mix)).map((m) => JSON.stringify(m)))]
    .sort((x, y) => size(JSON.parse(x)) - size(JSON.parse(y)))
    .slice(0, 150);
  if (tries.length) {
    const file = path.join(dir, "smaller.json");
    fs.writeFileSync(file, `[${tries.join(",")}]`);
    const times = new Map(kinds.map((d) => [d.key, d.times]));
    const again = await both("smaller", { MIX_FILE: file });
    kinds = shortest([...first.found, ...again.found]).map((d) => ({
      ...d,
      times: times.get(d.key) ?? 0,
    }));
  }
  const played = first.now.flatMap((r) => r.told);
  console.log(
    `seed ${seed}: ${first.now.length} mixes, ${played.length} steps, ${Math.round((Date.now() - began) / 1000)} s, ${first.found.length} mixes differ`,
  );
  for (const refused of [true, false]) {
    const list = kinds.filter((d) => d.refused === refused).sort((x, y) => y.times - x.times);
    console.log(`\n${refused ? "NEW REFUSALS" : "OTHER AMOUNTS"}: ${list.length} kinds`);
    for (const d of list) {
      const { steps, ...start } = d.mix;
      console.log(
        `\n* ${d.key.split(" | ").slice(1).filter(Boolean).join(", ")} (${d.times} mixes)`,
      );
      console.log(`  start ${JSON.stringify(start)}`);
      for (const s of steps) console.log(`  then  ${JSON.stringify(s)}`);
      console.log(`  old   ${d.old}\n  new   ${d.now}`);
    }
  }
  const broken = (rows) => rows.filter((l) => l.includes(" !! ")).length;
  console.log(
    `\nSteps after which a rule doesn't hold on the new code: ${broken(played)} of ${played.length} (${dir})`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
