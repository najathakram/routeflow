import * as fs from "fs";
import * as path from "path";

/**
 * IF-1b guard (decision 2026-12-01 invoice-first, PR 8): "the key changes no API behaviour". The start mode only
 * decides which screen web /invoices/new opens on. With `sale` set, POST /invoices and POST /orders/sell must answer
 * exactly as with `chooser`, so nothing that creates, sells or moves stock may read the key at all. Held statically:
 * the key literal lives in invoice-start-mode.ts and the settings audit copy only, and only the readers
 * listed below import the module. A new reader must come through this census (and IF-1S's ruling), never quietly.
 */
const SRC = path.resolve(__dirname, "..");
const KEY_HOMES = ["system-config/invoice-start-mode.ts", "system-config/settings-audit.ts"];
const MODULE_READERS = [
  "billing/feature-config.service.ts", // W-3162: the back office's Setup row says how New invoice starts; read only, no invoice, order or stock path
  "system-config/settings.controller.ts",
];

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

  it("only the settings controller and the back office's Setup read import the start-mode module (no invoice, order or stock path)", () => {
    const importers = files
      .filter((f) =>
        /from\s+["'][./]+(system-config\/)?invoice-start-mode["']/.test(fs.readFileSync(f, "utf8")),
      )
      .map(rel)
      .sort();
    expect(importers).toEqual(MODULE_READERS);
  });

  it("W-2923: no endpoint asks for `invoices_only`, so sell, price history, stock, order items, the uninvoiced list and counter sale answer as before", () => {
    const named = files
      .filter((f) => fs.readFileSync(f, "utf8").includes("invoices_only"))
      .map(rel)
      .sort();
    expect(named).toEqual([
      "invoices/invoice-led-change-guard.ts", // another setting: a future value of the invoice-led switch (W-2545 R7a)
      "system-config/invoice-start-mode.ts", // the list of modes
      "system-config/settings.controller.ts", // the words of the 400
    ]);
  });
});
