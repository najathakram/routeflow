#!/usr/bin/env node
// T4: check a hand-back against the 12-line form (scripts/brief/handback-template.md).
//   node scripts/brief/handback-check.mjs <file>
// Exit 0 when it passes; 1 with one line per problem; 2 on a usage error.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkHandback } from "./lib.mjs";

export function main(argv, { log = console.log, err = console.error } = {}) {
  const file = argv[0];
  if (!file) {
    err("usage: handback-check.mjs <file>");
    return 2;
  }
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    err(`handback-check: cannot read ${file}`);
    return 2;
  }
  const r = checkHandback(text);
  if (r.ok) {
    log("handback-check: ok");
    return 0;
  }
  for (const p of r.problems) log(`handback-check: ${p}`);
  return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
