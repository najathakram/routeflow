// Machine-local limits for the local gates (the API type-check gate, the verify seats). ONE reader so every gate
// takes its numbers the same way (R-466: a limit fixed to the 64 GB PC blocked the 16 GB Mac mini and 8 GB machines):
//   1. an env var (per shell),
//   2. a key in <heavy-slot dir>/limits.json (machine-local, never committed; RF_HEAVY_SLOT_DIR moves it),
//   3. a default the caller derives from the machine.
// A present but bad value is a NOTE and falls through to the next source; it never blocks.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseVmStat, resolveDir } from "./heavy-slot.mjs";

export const LIMITS_FILE = "limits.json";
export const GB = 1024 ** 3;

/** <heavy-slot dir>/limits.json for this env. */
export const limitsPathFor = (env = process.env) => path.join(resolveDir(env), LIMITS_FILE);

/** A number of GB >= 0 (a numeric string from env counts), else null. */
export function asGb(raw) {
  const n = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null;
}
asGb.what = "a number of GB >= 0";

/** A parser for a whole number in [lo, hi] (a numeric string from env counts), else null. */
export function wholeIn(lo, hi) {
  const parse = (raw) => {
    const n = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
    return Number.isInteger(n) && n >= lo && n <= hi ? n : null;
  };
  parse.what = `a whole number from ${lo} to ${hi}`;
  return parse;
}

/**
 * The first valid of env[envName] and limits.json[key]: { value, source, notes }, or { value: null, notes } when
 * neither gives one (the caller then uses its default). `parse(raw)` returns the value or null; `parse.what`
 * words a bad value's note.
 */
export function readMachineLimit({
  env = process.env,
  envName,
  key,
  parse,
  limitsPath = limitsPathFor(env),
  readFile = (f) => readFileSync(f, "utf8"),
}) {
  const notes = [];
  const raw = env[envName];
  if (raw !== undefined && raw !== "") {
    const v = parse(raw);
    if (v !== null) return { value: v, source: `${envName}=${raw}`, notes };
    notes.push(`${envName}="${raw}" is not ${parse.what}; ignored`);
  }
  let text = null;
  try {
    text = readFile(limitsPath);
  } catch {
    /* no machine-local limits file: the caller's default */
  }
  if (text !== null) {
    let cfg;
    try {
      cfg = JSON.parse(text);
    } catch {
      notes.push(`${limitsPath} is not valid JSON; ignored`);
    }
    if (cfg && typeof cfg === "object" && key in cfg) {
      const v = parse(cfg[key]);
      if (v !== null) return { value: v, source: `${limitsPath} ${key}`, notes };
      notes.push(`${limitsPath} ${key}=${JSON.stringify(cfg[key])} is not ${parse.what}; ignored`);
    }
  }
  return { value: null, notes };
}

export const gbText = (bytes) => (bytes / GB).toFixed(1);

/**
 * A free-RAM floor: { bytes, source, notes }. The env var or limits.json key in GB, else
 * min(maxGb, share x total RAM), so a small machine's floor stays well under its total.
 */
export function freeFloorFrom({
  env = process.env,
  envName,
  key,
  maxGb,
  share,
  totalBytes = os.totalmem(),
  ...io
}) {
  const got = readMachineLimit({ env, envName, key, parse: asGb, ...io });
  if (got.value !== null) return { bytes: got.value * GB, source: got.source, notes: got.notes };
  return {
    bytes: Math.min(maxGb * GB, share * totalBytes),
    source: `default min(${maxGb} GB, ${share} x ${gbText(totalBytes)} GB total)`,
    notes: got.notes,
  };
}

/** Free bytes now. On darwin, reclaimable pages count as free (vm_stat), as the heavy slot reads it. */
export function freeBytes({ freemem = os.freemem, platform = process.platform, vmStat } = {}) {
  let free = freemem();
  if (platform === "darwin") {
    try {
      const text = vmStat ? vmStat() : execFileSync("vm_stat", { encoding: "utf8", timeout: 5000 });
      free = parseVmStat(text) ?? free;
    } catch {
      /* keep os.freemem() */
    }
  }
  return free;
}
