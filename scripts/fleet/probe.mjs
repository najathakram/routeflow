#!/usr/bin/env node
// Small read-only probes for the job runner. One line out, exit 0 = ok, 1 = red.
// usage: probe.mjs watchdog --lock <file> [--repo owner/name] | disk --path <p> --min-gb <n>
//        | queue --dir <d> --max-min <n> | ops --url <u> | canary
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fleetDir, ghRun, loadConfig } from "./lib.mjs";

const res = (ok, line, extra = {}) => ({ ok, line, ...extra });

/** Is `pid` really the visibility watchdog? Same approach as scripts/visibility-watchdog.mjs identify(). */
export function identify(pid, { platform = process.platform, spawn = spawnSync } = {}) {
  const opts = { encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL" };
  if (platform === "win32") {
    const r = spawn(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`,
      ],
      opts,
    );
    if (r.error || r.status !== 0) return "unknown";
    const cmd = (r.stdout || "").trim();
    if (!cmd) return "gone";
    return /visibility-watchdog/.test(cmd) ? "watchdog" : "other";
  }
  const r = spawn("ps", ["-o", "command=", "-p", String(pid)], opts);
  if (r.error) return "unknown";
  if (r.status !== 0) return "gone";
  return /visibility-watchdog/.test(r.stdout || "") ? "watchdog" : "other";
}

export function watchdogProbe({
  lock,
  repo = "najathakram/routeflow",
  now = () => Date.now(),
  who = identify,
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
    // offline: unknown, which is RED below
  }
  if (vis !== "PUBLIC" && vis !== "PRIVATE") return res(false, `repo visibility unknown (${vis})`);
  if (!l)
    return vis === "PUBLIC"
      ? res(false, "repo PUBLIC and no watchdog lock")
      : res(true, "no watchdog needed (PRIVATE)");
  const left = (Date.parse(l.deadline) - now()) / 3_600_000;
  if (left > 0) {
    const id = who(l.pid);
    return id === "watchdog"
      ? res(true, `watchdog pid ${l.pid} alive, ${left.toFixed(1)} h to deadline (repo ${vis})`)
      : res(
          false,
          `watchdog pid ${l.pid} is ${id.toUpperCase()} with ${left.toFixed(1)} h to deadline`,
        );
  }
  return vis === "PUBLIC"
    ? res(false, `deadline passed ${(-left).toFixed(1)} h ago and repo is PUBLIC`)
    : res(true, "deadline passed, repo PRIVATE");
}

/** Machine name for disk-<machine>.json: config.machine.hosts[hostname] or config.machine.default. */
export const machineName = (config, host = os.hostname()) =>
  config.machine?.hosts?.[host] ?? config.machine?.default ?? "pc";

export function diskProbe({
  p,
  minGb,
  statfs = fs.statfsSync,
  dir = fleetDir(),
  machine = machineName(loadConfig()),
  now = () => Date.now(),
}) {
  const s = statfs(p);
  const freeGb = Math.round(((Number(s.bavail) * Number(s.bsize)) / 1024 ** 3) * 10) / 10;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, `disk-${machine}.json`),
    JSON.stringify({ machine, freeGb, at: new Date(now()).toISOString() }),
  );
  return res(freeGb >= minGb, `${freeGb.toFixed(1)} GB free on ${p} (floor ${minGb})`);
}

/** Enqueue time of a heavy-slot ticket from its zero-padded ms name prefix (the JSON is rewritten every 30 s). */
export const ticketMs = (name) => {
  const m = /^(\d{13,15})-/.exec(name);
  return m ? Number(m[1]) : null;
};

export function queueProbe({
  dir,
  maxMin,
  now = () => Date.now(),
  list = (d) => fs.readdirSync(d),
}) {
  let names;
  try {
    names = list(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return res(true, "no queue directory (nothing waiting)");
  }
  const times = names.map(ticketMs).filter((t) => t !== null);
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
