// Shared helpers for the fleet desk scripts. Everything with a side effect (gh, clock, files) is injectable.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const fleetDir = (home = os.homedir()) => path.join(home, ".routeflow", "fleet");
export const loadConfig = (file = path.join(HERE, "config.json")) =>
  JSON.parse(fs.readFileSync(file, "utf8"));

/** Real gh runner: args array in, stdout string out. */
export const ghRun = (args) =>
  execFileSync("gh", args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
  });

export const ghJson = (gh, args) => JSON.parse(gh(args));

export function appendLog(file, rec, now = () => new Date()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify({ at: now().toISOString(), ...rec }) + "\n");
}

/** Exclusive lock file. Returns release(), or null when another live holder has it. */
export function acquireLock(file, { now = () => Date.now(), staleMs = 10 * 60_000 } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(file, "wx");
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: now() }));
      fs.closeSync(fd);
      return () => fs.rmSync(file, { force: true });
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      let held;
      try {
        held = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch {
        held = { at: 0 };
      }
      if (now() - held.at < staleMs) return null;
      fs.rmSync(file, { force: true }); // stale: take over once
    }
  }
  return null;
}

/** Builder session registry: { "<pr>": "<session id>" } in the fleet dir. */
export const buildersFile = (dir) => path.join(dir, "builders.json");
export function readBuilders(dir) {
  try {
    return JSON.parse(fs.readFileSync(buildersFile(dir), "utf8"));
  } catch {
    return {};
  }
}
export function recordBuilder(dir, pr, session) {
  const all = readBuilders(dir);
  all[String(pr)] = session;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(buildersFile(dir), JSON.stringify(all, null, 2));
}

/** A PR body may carry `Builder-Session: <id>`; the registry wins. */
export function builderSessionOf(pr, body, dir) {
  const reg = readBuilders(dir)[String(pr)];
  if (reg) return reg;
  const m = /^Builder-Session:\s*(\S+)/im.exec(body ?? "");
  return m ? m[1] : null;
}

/** Parse the mark description written by mark.mjs: "R-123 | opus | sess=abc". */
export function parseMarkDescription(d = "") {
  const m = /^(R-\d+) \| (\S+) \| sess=(\S+)$/.exec(d);
  return m ? { reviewer: m[1], model: m[2], session: m[3] } : null;
}
