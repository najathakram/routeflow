// B806: the compile half of scripts/check-types-ratchet.mjs. Runs in its own Node process (the
// parent sets the heap) so it can report the compiler's OWN wall time and peak RSS portably:
// process.resourceUsage().maxRSS is the same measure on macOS and Linux. Prints one JSON line.
import path from "node:path";
import { performance } from "node:perf_hooks";
import ts from "typescript";
import { chunkRoots } from "./check-types-chunks.mjs";
import { isNoCheckFile } from "./check-types-ratchet-core.mjs";

const started = performance.now();
const configPath = path.resolve(process.argv[2] ?? "tsconfig.spec.json");
// W-1609: chunk k of K (scripts/lib/check-types-chunks.mjs); no arguments = the whole program.
const k = Number(process.argv[3] ?? 1);
const K = Number(process.argv[4] ?? 1);
const apiDir = path.dirname(configPath);

const parsed = ts.getParsedCommandLineOfConfigFile(
  configPath,
  {},
  {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (d) => {
      throw new Error(ts.flattenDiagnosticMessageText(d.messageText, "\n"));
    },
  },
);
const program = ts.createProgram({
  rootNames: chunkRoots(parsed.fileNames, k, K),
  options: { ...parsed.options, noEmit: true, incremental: false },
  projectReferences: parsed.projectReferences,
  configFileParsingDiagnostics: ts.getConfigFileParsingDiagnostics(parsed),
});
const rel = (f) => path.relative(apiDir, f).split(path.sep).join("/");
const nocheck = program
  .getSourceFiles()
  .filter((sf) => !rel(sf.fileName).startsWith("..") && !sf.isDeclarationFile)
  .filter((sf) => isNoCheckFile(sf))
  .map((sf) => rel(sf.fileName));
const diagnostics = ts.getPreEmitDiagnostics(program).map((d) => {
  const at = d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start) : null;
  return {
    file: d.file ? rel(d.file.fileName) : null,
    line: at ? at.line + 1 : 0,
    // W-1609: the position, not the message, identifies a diagnostic across chunks (a union prints in type-creation order).
    column: at ? at.character + 1 : 0,
    code: d.code,
    message: ts.flattenDiagnosticMessageText(d.messageText, "\n"),
  };
});

process.stdout.write(
  JSON.stringify({
    files: parsed.fileNames.length,
    diagnostics,
    nocheck,
    wallMs: Math.round(performance.now() - started),
    peakRssMb: Math.round(process.resourceUsage().maxRSS / 1024),
  }) + "\n",
);
