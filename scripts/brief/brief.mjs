#!/usr/bin/env node
// T3 + T9: write one agent brief.
//   node scripts/brief/brief.mjs --role builder|reviewer|fixer --item <file> [--paths a,b,...] [--out <file>]
// The shared block (scripts/brief/shared-block.md) comes first, byte for byte, so every brief of a fan-out shares
// its first bytes in the prompt cache. Then the role card (scripts/brief/roles/<role>.md), the item, and the
// code-map lines that name --paths (2 KB or less). Prints the brief (or writes --out); the last stdout line is
// JSON { bytes, sharedBytes, pointers, truncated }. Exit 2 on a usage error.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildBrief, mapPointers } from "./lib.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..", "..");

export function main(argv, { repo = REPO, log = console.log, err = console.error } = {}) {
  const arg = (n) => {
    const i = argv.indexOf(n);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const role = arg("--role");
  const itemFile = arg("--item");
  if (!role || !/^[a-z-]+$/.test(role) || !itemFile) {
    err(
      "usage: brief.mjs --role builder|reviewer|fixer --item <file> [--paths a,b] [--out <file>]",
    );
    return 2;
  }
  let shared, roleText, item;
  try {
    shared = readFileSync(join(repo, "scripts", "brief", "shared-block.md"), "utf8");
    roleText = readFileSync(join(repo, "scripts", "brief", "roles", `${role}.md`), "utf8");
    item = readFileSync(itemFile, "utf8");
  } catch (e) {
    err(`brief: ${e.code === "ENOENT" ? `not found: ${e.path}` : e.message}`);
    return 2;
  }
  const paths = (arg("--paths") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const { lines, truncated } = mapPointers(repo, paths);
  const brief = buildBrief({ shared, role: roleText, item, pointers: lines });
  const out = arg("--out");
  if (out) writeFileSync(out, brief.text);
  else log(brief.text);
  log(
    JSON.stringify({
      bytes: brief.bytes,
      sharedBytes: brief.sharedBytes,
      pointers: lines.length,
      truncated,
      ...(out ? { out } : {}),
    }),
  );
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
