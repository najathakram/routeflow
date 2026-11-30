#!/usr/bin/env node
// Small read-only probes for the job runner. One line out, exit 0 = ok, 1 = red.
// usage: probe.mjs watchdog --lock <file> [--repo owner/name] | disk --path <p> --min-gb <n>
//        | queue --dir <d> --max-min <n> | ops --url <u> | canary
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ghRun } from "./lib.mjs";

const res = (ok, line) => ({ ok, line });
const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export function watchdogProbe({
  lock,
  repo = "najathakram/routeflow",
  now = () => Date.now(),
  alive = pidAlive,
  readFile = (f) => fs.readFileSync(f, "utf8"),
  gh = ghRun,
}) {
  let l = null;
  try {
    l = JSON.parse(readFile(lock));
  } catch {
    // no lock file
  }
  let vis = "unknown";
  try {
    vis = JSON.parse(gh(["repo", "view", repo, "--json", "visibility"])).visibility;
  } catch {
    // offline: leave unknown
  }
  if (!l)
    return vis === "PUBLIC"
      ? res(false, "repo PUBLIC and no watchdog lock")
      : res(true, `no watchdog needed (${vis})`);
  const left = (Date.parse(l.deadline) - now()) / 3_600_000;
  if (left > 0)
    return alive(l.pid)
      ? res(true, `watchdog pid ${l.pid} alive, ${left.toFixed(1)} h to deadline`)
      : res(false, `watchdog pid ${l.pid} DEAD with ${left.toFixed(1)} h to deadline`);
  return vis === "PUBLIC"
    ? res(false, `deadline passed ${(-left).toFixed(1)} h ago and repo is PUBLIC`)
    : res(true, `deadline passed, repo ${vis}`);
}

export function diskProbe({ p, minGb, statfs = fs.statfsSync }) {
  const s = statfs(p);
  const free = (Number(s.bavail) * Number(s.bsize)) / 1024 ** 3;
  return res(free >= minGb, `${free.toFixed(1)} GB free on ${p} (floor ${minGb})`);
}

const listMtimes = (d) => fs.readdirSync(d).map((n) => fs.statSync(path.join(d, n)).mtimeMs);

export function queueProbe({ dir, maxMin, now = () => Date.now(), list = listMtimes }) {
  let times;
  try {
    times = list(dir);
  } catch {
    return res(true, "no queue directory (nothing waiting)");
  }
  if (!times.length) return res(true, "queue empty");
  const age = (now() - Math.min(...times)) / 60_000;
  return res(
    age <= maxMin,
    `oldest push-check wait ${age.toFixed(0)} min of ${times.length} queued (limit ${maxMin})`,
  );
}

export async function opsProbe({ url, fetchFn = fetch }) {
  try {
    const j = await (await fetchFn(url, { signal: AbortSignal.timeout(5000) })).json();
    return res(j.ok === true, `ops monitor ok=${j.ok}`);
  } catch (e) {
    return res(false, `ops monitor unreachable: ${e.message}`);
  }
}

const flags = (rest) => {
  const o = {};
  for (let i = 0; i < rest.length; i++)
    if (rest[i].startsWith("--")) o[rest[i].slice(2)] = rest[i + 1];
  return o;
};

export async function main(argv, deps = {}) {
  const [kind, ...rest] = argv;
  const o = flags(rest);
  let r;
  if (kind === "watchdog") r = watchdogProbe({ lock: o.lock, repo: o.repo, ...deps });
  else if (kind === "disk") r = diskProbe({ p: o.path, minGb: Number(o["min-gb"]), ...deps });
  else if (kind === "queue") r = queueProbe({ dir: o.dir, maxMin: Number(o["max-min"]), ...deps });
  else if (kind === "ops") r = await opsProbe({ url: o.url, ...deps });
  else if (kind === "canary") r = res(true, `canary alive ${new Date().toISOString()}`);
  else r = res(false, `unknown probe ${kind}`);
  console.log(`${r.ok ? "OK" : "RED"} ${kind}: ${r.line}`);
  return r.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
