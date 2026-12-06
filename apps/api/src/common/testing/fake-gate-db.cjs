// Preload fixture for the prod-migrate end-to-end specs (W-1555; B1553 test-override ruling, Amendment 1: no test hook
// in any script, specs inject fakes). Loaded via NODE_OPTIONS="--require <this file>". It replaces the deploy-gated
// step's two INPUTS, never the script's logic:
//   FAKE_GATE_DB=applied|down   the `pg` module: a Client that never opens a socket. `applied` reports every folder of
//                               FAKE_GATE_DIR (as listed below) applied; `down` refuses the connection like a dead
//                               database.
//   FAKE_GATE_DIR + FAKE_GATE_FOLDER   fs.readdirSync of exactly that one resolved directory also lists that folder
//                               (a gated folder this tree does not hold yet); every other path passes through.
// Each stand-in writes one `FAKE_GATE_DB:` marker line to stderr, so a pass can never come from a real database. The
// preload removes itself from NODE_OPTIONS, so only the process under test is affected (prisma, drift, npx are not).
"use strict";

if (!process.env.JEST_WORKER_ID) {
  throw new Error("fake-gate-db.cjs is a jest-only fixture: JEST_WORKER_ID is unset");
}

const fs = require("fs");
const path = require("path");
const Module = require("module");

const MARK = "FAKE_GATE_DB";
const mode = process.env.FAKE_GATE_DB;
const dir = process.env.FAKE_GATE_DIR ? path.resolve(process.env.FAKE_GATE_DIR) : null;
const extra = process.env.FAKE_GATE_FOLDER;
delete process.env.NODE_OPTIONS;

const realReaddirSync = fs.readdirSync;
const folderNames = () =>
  realReaddirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);

if (dir && extra) {
  const fakeDirent = (name) => ({
    name,
    parentPath: dir,
    isDirectory: () => true,
    isFile: () => false,
    isSymbolicLink: () => false,
  });
  // Windows paths compare case-insensitively (a drive letter may arrive as c: or C:); still exactly one directory.
  const same = (p) =>
    process.platform === "win32"
      ? path.resolve(p).toLowerCase() === dir.toLowerCase()
      : path.resolve(p) === dir;
  fs.readdirSync = function readdirSync(p, opts) {
    const out = realReaddirSync.call(this, p, opts);
    if (typeof p !== "string" || !same(p)) return out;
    process.stderr.write(`${MARK}: listing ${extra} in the migrations folder\n`);
    const names = out.map((d) => (typeof d === "string" ? d : d.name));
    if (names.includes(extra)) return out;
    const withTypes = opts !== null && typeof opts === "object" && opts.withFileTypes;
    return [...out, withTypes ? fakeDirent(extra) : extra];
  };
  Module.syncBuiltinESMExports();
}

if (mode === "applied" || mode === "down") {
  class Client {
    async connect() {
      if (mode === "down") {
        process.stderr.write(`${MARK}: refusing the connection (no socket opened)\n`);
        const err = new Error("connect ECONNREFUSED (fake-gate-db)");
        err.code = "ECONNREFUSED";
        throw err;
      }
    }
    async query() {
      process.stderr.write(`${MARK}: every listed folder reported applied (no socket opened)\n`);
      const names = new Set(dir ? folderNames() : []);
      if (extra) names.add(extra);
      return { rows: [...names].map((migration_name) => ({ migration_name })) };
    }
    async end() {}
  }
  const realLoad = Module._load;
  Module._load = function load(request, parent, isMain) {
    if (request === "pg") return { Client };
    return realLoad.call(this, request, parent, isMain);
  };
}
