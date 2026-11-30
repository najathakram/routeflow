#!/usr/bin/env node
// Prints, and with --apply creates, ONE scheduled entry for this machine that runs jobs.mjs every 5 minutes
// (schtasks on Windows, a launchd agent on macOS). Without --apply nothing is changed.
// usage: install-scheduler.mjs [--apply] [--remove]
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HERE } from "./lib.mjs";

export const TASK = "RouteFlowFleetJobs";
export const LABEL = "io.routeflow.fleet-jobs";

/** Pure plan: files to write and commands to run. */
export function plan({ platform, node, script, home, uid = 501, remove = false }) {
  if (platform === "win32") {
    // A tiny VBScript launcher runs node with a hidden window (style 0), so no console flashes every
    // 5 minutes, and keeps /TR well under its 261-character limit.
    const vbs = path.win32.join(home, ".routeflow", "fleet", "run-jobs-hidden.vbs");
    const q = (s) => `""${s}""`;
    const content = `CreateObject("WScript.Shell").Run "${q(node)} ${q(script)} run", 0, True\r\n`;
    const tr = `wscript.exe //B //Nologo "${vbs}"`;
    return remove
      ? { files: [], commands: [["schtasks", "/Delete", "/TN", TASK, "/F"]] }
      : {
          files: [{ path: vbs, content }],
          commands: [
            ["schtasks", "/Create", "/TN", TASK, "/SC", "MINUTE", "/MO", "5", "/TR", tr, "/F"],
          ],
        };
  }
  if (platform === "darwin") {
    const file = path.join(home, "Library", "LaunchAgents", `${LABEL}.plist`);
    const logs = path.join(home, ".routeflow", "fleet", "launchd.log");
    const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${LABEL}</string>
<key>ProgramArguments</key><array><string>${node}</string><string>${script}</string><string>run</string></array>
<key>StartInterval</key><integer>300</integer>
<key>RunAtLoad</key><true/>
<key>StandardOutPath</key><string>${logs}</string>
<key>StandardErrorPath</key><string>${logs}</string>
</dict></plist>
`;
    return remove
      ? { files: [], commands: [["launchctl", "bootout", `gui/${uid}/${LABEL}`]] }
      : {
          files: [{ path: file, content }],
          commands: [["launchctl", "bootstrap", `gui/${uid}`, file]],
        };
  }
  throw new Error(`unsupported platform ${platform}`);
}

export function main(
  argv,
  {
    platform = process.platform,
    run = (c) => execFileSync(c[0], c.slice(1), { stdio: "inherit" }),
    write = (f, c) => (fs.mkdirSync(path.dirname(f), { recursive: true }), fs.writeFileSync(f, c)),
    log = console,
    home = os.homedir(),
  } = {},
) {
  const apply = argv.includes("--apply");
  const p = plan({
    platform,
    node: process.execPath,
    script: path.join(HERE, "jobs.mjs"),
    home,
    uid: process.getuid?.() ?? 501,
    remove: argv.includes("--remove"),
  });
  for (const f of p.files) log.log(`write ${f.path}\n${f.content}`);
  for (const c of p.commands)
    log.log(`run   ${c.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ")}`);
  if (!apply) {
    log.log("dry run: pass --apply to create the entry (one per machine)");
    return 0;
  }
  for (const f of p.files) write(f.path, f.content);
  for (const c of p.commands) run(c);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
