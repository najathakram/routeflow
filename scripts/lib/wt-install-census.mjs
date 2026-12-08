// wt-install-census.mjs — how the session trees under the wt root got their node_modules: linked from the shared
// store by scripts/tree-install.mjs (node_modules/.tree-install.json present) or a plain npm ci / npm install (a
// node_modules with no marker, ~2 GB each). The janitor report prints it, so a lane that bypasses tree-install shows.
import fs from "node:fs";
import path from "node:path";

export const TREE_MARKER = ".tree-install.json"; // the marker tree-install writes (scripts/tree-install.mjs)

/** { linked, plain, none, plainTrees } over the folders directly under `wtRoot`. A missing root counts nothing. */
export function installCensus(wtRoot) {
  const out = { linked: 0, plain: 0, none: 0, plainTrees: [] };
  let names = [];
  try {
    names = fs.readdirSync(wtRoot, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of names) {
    if (!e.isDirectory()) continue;
    const nm = path.join(wtRoot, e.name, "node_modules");
    if (!fs.existsSync(nm)) out.none++;
    else if (fs.existsSync(path.join(nm, TREE_MARKER))) out.linked++;
    else {
      out.plain++;
      out.plainTrees.push(e.name);
    }
  }
  out.plainTrees.sort();
  return out;
}

export const censusLine = (c) =>
  `wt trees: ${c.linked} linked from the store, ${c.plain} plain npm ci, ${c.none} without node_modules`;
