#!/usr/bin/env node
// Prints, and with --apply creates, ONE scheduled entry for this machine that runs the fleet jobs every 5 minutes
// (schtasks on Windows, a launchd agent on macOS). Without --apply nothing is changed.
// The entry runs a self-contained copy of launcher.mjs in ~/.routeflow/fleet/, which runs
// <checkout>/scripts/fleet/jobs.mjs, or writes a red scheduler-heartbeat.json when that file is gone.
// usage: install-scheduler.mjs --checkout <master checkout> [--apply] | --remove [--apply]
//   --checkout is required with --apply: it must hold scripts/fleet/jobs.mjs and be on branch master.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HERE } from "./lib.mjs";

export const TASK = "RouteFlowFleetJobs";
export const LABEL = "io.routeflow.fleet-jobs";
const xml = (s) =>
  String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");

/**
 * Pure plan: files to write, files to delete, commands to run ({ argv, ignoreError }).
 */
export function plan({
  platform,
  node,
  checkout,
  launcherSource,
  home,
  uid = 501,
  remove = false,
}) {
  const p = platform === "win32" ? path.win32 : path.posix;
  const fleet = p.join(home, ".routeflow", "fleet");
  const launcher = p.join(fleet, "launcher.mjs");
  if (platform === "win32") {
    // A VBScript wrapper runs node hidden (style 0): no console flash every 5 minutes, /TR stays short.
    const vbs = p.join(fleet, "run-jobs-hidden.vbs");
    if (remove)
      return {
        files: [],
        deletes: [vbs, launcher],
        commands: [{ argv: ["schtasks", "/Delete", "/TN", TASK, "/F"], ignoreError: true }],
      };
    const q = (s) => `""${s}""`;
    const content = `CreateObject("WScript.Shell").Run "${q(node)} ${q(launcher)} ${q(checkout)}", 0, True\r\n`;
    const tr = `wscript.exe //B //Nologo "${vbs}"`;
    return {
      files: [
        { path: launcher, content: launcherSource },
        { path: vbs, content },
      ],
      deletes: [],
      commands: [
        {
          argv: ["schtasks", "/Create", "/TN", TASK, "/SC", "MINUTE", "/MO", "5", "/TR", tr, "/F"],
        },
      ],
    };
  }
  if (platform === "darwin") {
    const file = p.join(home, "Library", "LaunchAgents", `${LABEL}.plist`);
    const logs = p.join(fleet, "launchd.log");
    const bootout = { argv: ["launchctl", "bootout", `gui/${uid}/${LABEL}`], ignoreError: true };
    if (remove) return { files: [], deletes: [file, launcher], commands: [bootout] };
    const s = (v) => `<string>${xml(v)}</string>`;
    const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key>${s(LABEL)}
<key>ProgramArguments</key><array>${s(node)}${s(launcher)}${s(checkout)}</array>
<key>StartInterval</key><integer>300</integer>
<key>RunAtLoad</key><true/>
<key>StandardOutPath</key>${s(logs)}
<key>StandardErrorPath</key>${s(logs)}
</dict></plist>
`;
    return {
      files: [
        { path: launcher, content: launcherSource },
        { path: file, content },
      ],
      deletes: [],
      commands: [bootout, { argv: ["launchctl", "bootstrap", `gui/${uid}`, file] }],
    };
  }
  throw new Error(`unsupported platform ${platform}`);
}

/** The checkout must hold scripts/fleet/jobs.mjs and be on master. Returns { ok, why, head }. */
export function checkCheckout(checkout, { exists = fs.existsSync, git } = {}) {
  if (!checkout) return { ok: false, why: "--checkout <path> is required with --apply" };
  if (!exists(path.join(checkout, "scripts", "fleet", "jobs.mjs")))
    return { ok: false, why: `no scripts/fleet/jobs.mjs in ${checkout}` };
  let branch;
  let head;
  try {
    branch = git(["-C", checkout, "rev-parse", "--abbrev-ref", "HEAD"]).trim();
    head = git(["-C", checkout, "rev-parse", "HEAD"]).trim();
  } catch (e) {
    return { ok: false, why: `git failed in ${checkout}: ${e.message}` };
  }
  if (branch !== "master") return { ok: false, why: `${checkout} is on ${branch}, not master` };
  return { ok: true, head };
}

const flag = (argv, name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);

export function main(
  argv,
  {
    platform = process.platform,
    run = (c) => execFileSync(c[0], c.slice(1), { stdio: "inherit" }),
    write = (f, c) => (fs.mkdirSync(path.dirname(f), { recursive: true }), fs.writeFileSync(f, c)),
    remove: del = (f) => fs.rmSync(f, { force: true }),
    exists = fs.existsSync,
    git = (args) => execFileSync("git", args, { encoding: "utf8" }),
    launcherSource = fs.readFileSync(path.join(HERE, "launcher.mjs"), "utf8"),
    log = console,
    home = os.homedir(),
  } = {},
) {
  const apply = argv.includes("--apply");
  const removing = argv.includes("--remove");
  const checkout = flag(argv, "--checkout");
  if (!removing) {
    const c = checkCheckout(checkout, { exists, git });
    if (!c.ok) {
      if (apply) {
        (log.error ?? log.log)(`install-scheduler: refused: ${c.why}`);
        return 2;
      }
      log.log(`note: ${c.why} (fine for a dry run; --apply will refuse)`);
    } else log.log(`checkout ${checkout} on master @ ${c.head}`);
  }
  const p = plan({
    platform,
    node: process.execPath,
    checkout: checkout ?? "<checkout>",
    launcherSource,
    home,
    uid: process.getuid?.() ?? 501,
    remove: removing,
  });
  for (const f of p.files)
    log.log(
      `write ${f.path}${f.path.endsWith("launcher.mjs") ? " (copy of launcher.mjs)" : `\n${f.content}`}`,
    );
  for (const f of p.deletes) log.log(`delete ${f}`);
  for (const c of p.commands)
    log.log(
      `run   ${c.argv.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ")}${c.ignoreError ? "   (error ignored)" : ""}`,
    );
  if (!apply) {
    log.log("dry run: pass --apply to change this machine (one entry per machine)");
    return 0;
  }
  for (const f of p.files) write(f.path, f.content);
  for (const c of p.commands) {
    try {
      run(c.argv);
    } catch (e) {
      if (!c.ignoreError) throw e;
    }
  }
  for (const f of p.deletes) del(f);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
