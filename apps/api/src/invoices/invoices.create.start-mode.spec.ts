import * as fs from "fs";
import * as path from "path";

/**
 * IF-1b guard (decision 2026-12-01 invoice-first, PR 8): "the key changes no API behaviour". The start mode only
 * decides which screen web /invoices/new opens on. With `sale` set, POST /invoices and POST /orders/sell must answer
 * exactly as with `chooser`, so nothing that creates, sells or moves stock may read the key at all. Held statically:
 * the key literal lives in invoice-start-mode.ts and the settings audit copy only, and only the settings controller
 * imports the module. A new reader must come through this census (and IF-1S's ruling), never quietly.
 */
const SRC = path.resolve(__dirname, "..");
const KEY_HOMES = ["system-config/invoice-start-mode.ts", "system-config/settings-audit.ts"];
const MODULE_READERS = ["system-config/settings.controller.ts"];

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return sourceFiles(p);
    return /\.ts$/.test(e.name) && !/\.spec\.ts$/.test(e.name) ? [p] : [];
  });
}
const rel = (p: string) => path.relative(SRC, p).split(path.sep).join("/");

describe("IF-1b: invoices.startMode changes no API behaviour", () => {
  const files = sourceFiles(SRC);

  it("the key literal appears only in its own module and the settings audit copy", () => {
    const spelled = files
      .filter((f) => fs.readFileSync(f, "utf8").includes("invoices.startMode"))
      .map(rel)
      .sort();
    expect(spelled).toEqual([...KEY_HOMES].sort());
  });

  it("only the settings controller imports the start-mode module (no invoice, order or stock path)", () => {
    const importers = files
      .filter((f) =>
        /from\s+["'][./]+(system-config\/)?invoice-start-mode["']/.test(fs.readFileSync(f, "utf8")),
      )
      .map(rel)
      .sort();
    expect(importers).toEqual(MODULE_READERS);
  });
});
