// Shared helpers for the fleet desk scripts. Everything with a side effect (gh, clock, files) is injectable.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const fleetDir = (home = os.homedir()) => path.join(home, ".routeflow", "fleet");
export const loadConfig = (file = path.join(HERE, "config.json")) =>
  JSON.parse(fs.readFileSync(file, "utf8"));

/** Every gh call times out after this (merge-desk.mjs sizes its merge reserve from it). */
export const GH_TIMEOUT_MS = 60_000;

/** Real gh runner: args array in, stdout string out. */
export const ghRun = (args) =>
  execFileSync("gh", args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: GH_TIMEOUT_MS,
  });

export const ghJson = (gh, args) => JSON.parse(gh(args));

/**
 * Write a file atomically: a temp file in the same directory, then rename over the target, so a reader never
 * sees a half-written heartbeat or status. Objects are JSON-encoded; strings are written as they are.
 */
export function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`,
  );
  fs.writeFileSync(tmp, typeof data === "string" ? data : JSON.stringify(data));
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      // Windows: a reader holding the target open makes rename fail briefly; retry, then give up cleanly.
      if (i >= 4 || !["EPERM", "EBUSY", "EACCES"].includes(e.code)) {
        fs.rmSync(tmp, { force: true });
        throw e;
      }
      const until = Date.now() + 50;
      while (Date.now() < until);
    }
  }
}

export function appendLog(file, rec, now = () => new Date()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify({ at: now().toISOString(), ...rec }) + "\n");
}

/**
 * Exclusive lock file holding a random nonce. Returns { release, refresh } or null when another live holder
 * has it. release() removes the file only while it still carries our nonce. An unreadable lock counts as
 * live until its mtime is older than staleMs.
 */
export function acquireLock(file, { now = () => Date.now(), staleMs = 10 * 60_000 } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const nonce = crypto.randomBytes(12).toString("hex");
  const body = () => JSON.stringify({ pid: process.pid, nonce, at: now() });
  const ours = () => {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8")).nonce === nonce;
    } catch {
      return false;
    }
  };
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(file, "wx");
      fs.writeSync(fd, body());
      fs.closeSync(fd);
      return {
        release: () => ours() && fs.rmSync(file, { force: true }),
        refresh: () => ours() && fs.writeFileSync(file, body()),
      };
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      let at;
      try {
        at = JSON.parse(fs.readFileSync(file, "utf8")).at;
        if (typeof at !== "number") throw new Error("no at");
      } catch {
        try {
          at = fs.statSync(file).mtimeMs;
        } catch {
          continue; // vanished meanwhile: try again
        }
      }
      if (now() - at < staleMs) return null;
      fs.rmSync(file, { force: true }); // stale: take over once
    }
  }
  return null;
}

/** The builder session lives in a `fleet/builder` commit status on the head sha: "sess=<id>". */
export const BUILDER_CONTEXT = "fleet/builder";
export function builderFromStatuses(statuses = []) {
  const s = statuses.find((x) => x.context === BUILDER_CONTEXT);
  const m = /^sess=([\w-]{4,60})$/.exec(s?.description ?? "");
  return m ? m[1] : null;
}

/** Parse the mark description written by mark.mjs: "R-123 | opus | sess=abc". */
export function parseMarkDescription(d = "") {
  const m = /^(R-\d+) \| (\S+) \| sess=(\S+)$/.exec(d);
  return m ? { reviewer: m[1], model: m[2], session: m[3] } : null;
}
