// W-3170: rf runs the current tree, reads never queue behind a writer, a write that gives up says
// that nothing was saved, and the monitor's pull is outside the lock.
import "./local-tree.mjs";
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LEGACY_CONFIG } from "./legacy-config.mjs";
import { makeRegisterRepo } from "./register-fixture.mjs";
import * as store from "../lib/store.mjs";
import { appendEvents, readAllEvents, syncSpecs, withSpecsLock } from "../lib/store.mjs";
import { newEventId } from "../lib/ids.mjs";
import { pidAlive } from "../lib/single-instance.mjs";
import { createCollector } from "../lib/collector.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const RF = join(REPO, "tools", "ops-monitor", "bin", "rf.mjs");
const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const T = { timeout: 600000 };

let tmp, env, remote;

function clone(name) {
  const dir = join(tmp, name);
  git(tmp, "clone", "--quiet", remote, dir);
  git(dir, "config", "user.name", "Lock Test");
  git(dir, "config", "user.email", "lock@example.com");
  return dir;
}

before(() => {
  tmp = mkdtempSync(join(tmpdir(), "rfops-lock-"));
  remote = join(tmp, "remote.git");
  git(tmp, "init", "--bare", "--quiet", "--initial-branch=main", remote);
  const specs = clone("specs");
  mkdirSync(join(specs, "ops"), { recursive: true });
  writeFileSync(join(specs, "ops", "config.json"), JSON.stringify(LEGACY_CONFIG));
  writeFileSync(join(specs, "README.md"), "specs\n");
  git(specs, "add", "README.md");
  git(specs, "commit", "--quiet", "-m", "init");
  git(specs, "push", "--quiet", "-u", "origin", "main");
  env = {
    ...process.env,
    RF_OPS_HOME: join(tmp, "home"),
    RF_SPECS_DIR: specs,
    RF_SPECS_REMOTE: remote,
    RF_MACHINE: "testbox",
    RF_REPO_ROOT: makeRegisterRepo(join(tmp, "product")),
    RF_ACTOR: "lock-test",
  };
  delete env.RF_LANE;
  delete env.RF_NO_SYNC;
});

after(() => rmSync(tmp, { recursive: true, force: true }));

function run(args, extra = {}, script = RF, timeout = 200000) {
  return new Promise((res) => {
    execFile(
      process.execPath,
      [script, ...args],
      { env: { ...env, ...extra }, encoding: "utf8", timeout },
      (err, stdout, stderr) =>
        res({ code: err ? (err.code ?? "killed") : 0, stdout, stderr, killed: !!err?.killed }),
    );
  });
}

/** Runs `fn` while this process holds the ops lock of the test home. */
const whileHeld = (fn) => withSpecsLock(fn, { home: env.RF_OPS_HOME });
const newItem = (id, extra) =>
  run(["item", "new", "--id", id, "--title", `item ${id}`, "--type", "chore"], extra);
const ids = () => readAllEvents(env.RF_SPECS_DIR).map((e) => e.item);

test("a read answers at once while another process holds the lock", T, async () => {
  assert.equal((await newItem("W-1")).code, 0);
  await whileHeld(async () => {
    for (const args of [["item", "show", "W-1", "--no-sync"], ["item", "show", "W-1"], ["ls"]]) {
      const r = await run(args, {}, RF, 30000);
      assert.equal(r.code, 0, `${args.join(" ")}: ${r.stderr}`);
      assert.match(r.stdout, /item W-1/);
    }
  });
});

test("a write that cannot get the lock says nothing was saved; the retry saves", T, async () => {
  await whileHeld(async () => {
    const r = await newItem("W-2", { RF_GIVE_UP_MS: "1500" });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Nothing was saved/);
  });
  assert.ok(!ids().includes("W-2"));
  assert.equal((await newItem("W-2")).code, 0);
  assert.equal(ids().filter((i) => i === "W-2").length, 1);
});

test("a caller killed while waiting leaves nothing written and no lock", T, async () => {
  await whileHeld(async () => {
    const child = spawn(
      process.execPath,
      [RF, "item", "new", "--id", "W-3", "--title", "x", "--type", "chore"],
      { env, stdio: "ignore" },
    );
    await new Promise((r) => setTimeout(r, 3000));
    child.kill();
    await new Promise((r) => child.once("exit", r));
  });
  assert.ok(!existsSync(join(env.RF_OPS_HOME, "specs.lock")));
  assert.ok(!ids().includes("W-3"));
});

test("two writes at once, then five at once: all saved", T, async () => {
  for (const batch of [
    ["W-10", "W-11"],
    ["W-20", "W-21", "W-22", "W-23", "W-24"],
  ]) {
    const results = await Promise.all(batch.map((id) => newItem(id)));
    for (const r of results) assert.equal(r.code, 0, r.stderr);
    for (const id of batch) assert.equal(ids().filter((i) => i === id).length, 1, id);
  }
});

test("a wait for the lock is said on stderr", T, async () => {
  const said = [];
  const real = process.stderr.write;
  process.stderr.write = (s) => said.push(String(s));
  try {
    await whileHeld(() =>
      assert.rejects(
        withSpecsLock(() => {}, { home: env.RF_OPS_HOME, waitMs: 400, waitNoteMs: 100 }),
        (e) => e.code === "SPECS_BUSY",
      ),
    );
  } finally {
    process.stderr.write = real;
  }
  assert.ok(said.filter((s) => /waiting for the lock/.test(s)).length >= 2, said.join(""));
});

test("sync after fetchSpecs applies the fetched commits without the network", T, async () => {
  const reader = clone("reader");
  const other = clone("other");
  writeFileSync(join(other, "note.txt"), "n\n");
  git(other, "pull", "--quiet", "--rebase");
  git(other, "add", "note.txt");
  git(other, "commit", "--quiet", "-m", "note");
  git(other, "push", "--quiet");
  const fetched = await store.fetchSpecs(reader);
  assert.equal(fetched.ok, true);
  git(reader, "remote", "set-url", "origin", join(tmp, "gone.git")); // any network use now fails
  const r = await syncSpecs(reader, { fetched });
  assert.equal(r.ok, true, r.error);
  assert.ok(existsSync(join(reader, "note.txt")));
  const down = await store.fetchSpecs(reader);
  assert.equal(down.ok, false);
  assert.equal((await syncSpecs(reader, { fetched: down })).pulled, false);
});

test("the monitor's specs pass fetches before it takes the lock", T, async () => {
  const calls = [];
  const fetched = { ok: true };
  const collector = createCollector({
    repoRoot: tmp,
    specsDir: env.RF_SPECS_DIR,
    exec: async () => ({ code: 1, stdout: "", stderr: "" }),
    log: () => {},
    onUpdate: () => {},
    deps: {
      store: {
        fetchSpecs: async () => (calls.push("fetch"), fetched),
        tryWithSpecsLock: async (fn) => (calls.push("lock"), { ran: true, value: await fn() }),
        syncSpecs: async (_d, o) => (calls.push(o?.fetched === fetched ? "apply" : "pull"), {}),
        readAllEvents: () => [],
      },
      config: { specsRemote: () => remote },
      loadConfig: () => ({ lanes: [] }),
      specsExtras: async () => ({}),
    },
  });
  await collector.runOnce("specs");
  assert.deepEqual(calls, ["fetch", "lock", "apply"]);
});

/** A checkout of this code with its own origin/master; `ahead` commits of ops code it does not have. */
function checkout(name, { ahead = 0 } = {}) {
  const dir = join(tmp, name);
  mkdirSync(join(dir, ".claude", "hooks"), { recursive: true });
  cpSync(join(REPO, "tools", "ops-monitor"), join(dir, "tools", "ops-monitor"), {
    recursive: true,
  });
  cpSync(join(REPO, ".claude", "hooks"), join(dir, ".claude", "hooks"), { recursive: true });
  const bare = join(tmp, `${name}.git`);
  git(tmp, "init", "--bare", "--quiet", "--initial-branch=master", bare);
  git(dir, "init", "--quiet", "--initial-branch=master");
  git(dir, "config", "user.name", "Lock Test");
  git(dir, "config", "user.email", "lock@example.com");
  git(dir, "remote", "add", "origin", bare);
  git(dir, "add", ".claude", "tools");
  git(dir, "commit", "--quiet", "-m", "base");
  for (let i = 0; i < ahead; i++) {
    writeFileSync(join(dir, "tools", "ops-monitor", "NEW.txt"), `${i}\n`);
    git(dir, "add", "tools/ops-monitor/NEW.txt");
    git(dir, "commit", "--quiet", "-m", `ops ${i}`);
  }
  git(dir, "push", "--quiet", "origin", "master");
  if (ahead) git(dir, "switch", "--quiet", "--detach", `HEAD~${ahead}`);
  return dir;
}

test("rf runs the current tree's copy; RF_OPS_TREE=local keeps its own", T, async () => {
  const tree = join(tmp, "current");
  mkdirSync(join(tree, "tools", "ops-monitor", "bin"), { recursive: true });
  writeFileSync(
    join(tree, "tools", "ops-monitor", "bin", "rf.mjs"),
    "export async function main(a) { console.log(`CURRENT ${a.join(' ')}`); return 0; }\n",
  );
  git(tree, "init", "--quiet", "--initial-branch=master");
  git(tree, "config", "user.name", "Lock Test");
  git(tree, "config", "user.email", "lock@example.com");
  git(tree, "add", "tools");
  git(tree, "commit", "--quiet", "-m", "current");
  git(tree, "update-ref", "refs/remotes/origin/master", "HEAD");
  const user = join(tmp, "user");
  mkdirSync(join(user, ".routeflow", "fleet"), { recursive: true });
  writeFileSync(
    join(user, ".routeflow", "fleet", "scheduler-heartbeat.json"),
    JSON.stringify({ at: new Date().toISOString(), checkout: tree }),
  );
  const home = { HOME: user, USERPROFILE: user };
  const redirected = await run(["ls", "--no-sync"], { ...home, RF_OPS_TREE: "" });
  assert.equal(redirected.stdout, "CURRENT ls --no-sync\n", redirected.stderr);
  const local = await run(["ls", "--no-sync"], { ...home, RF_OPS_TREE: "local" });
  assert.doesNotMatch(local.stdout, /CURRENT/);
  assert.equal(local.code, 0, local.stderr);
});

test("doctor warns and exits 1 when its ops code is behind; offline is not red", T, async () => {
  const script = (dir) => join(dir, "tools", "ops-monitor", "bin", "rf.mjs");
  const fresh = checkout("fresh");
  let r = await run(["doctor"], {}, script(fresh));
  assert.match(r.stdout, /^ok\s+code/m, r.stdout + r.stderr);
  const old = checkout("old", { ahead: 1 });
  r = await run(["doctor"], {}, script(old));
  assert.match(r.stdout, /^WARN\s+code.*1 commit\(s\) behind/m, r.stdout + r.stderr);
  assert.equal(r.code, 1);
  const brief = execFileSync(process.execPath, [join(old, ".claude", "hooks", "ops-brief.mjs")], {
    env: { ...env, RF_OPS_GATE: "", CI: "", RF_BRIEF_NO_REFRESH: "1" },
    input: JSON.stringify({ session_id: "s1", hook_event_name: "SessionStart", cwd: old }),
    encoding: "utf8",
  });
  assert.match(brief, /1 commit\(s\) behind/);
  const shallow = join(old, ".git", "shallow");
  writeFileSync(shallow, git(old, "rev-parse", "HEAD"));
  r = await run(["doctor"], {}, script(old));
  assert.match(r.stdout, /code.*couldn't check/m);
  assert.equal(r.code, 0, r.stdout);
  rmSync(shallow);
  git(old, "remote", "set-url", "origin", join(tmp, "gone.git"));
  r = await run(["doctor"], {}, script(old));
  assert.match(r.stdout, /code.*couldn't check/m);
  assert.equal(r.code, 0, r.stdout);
});

const event = (machine, item) => ({
  v: 1,
  id: newEventId(machine, Date.now()),
  ts: new Date().toISOString(),
  machine,
  actor: "t",
  lane: null,
  kind: "item.new",
  item,
  data: { title: `${machine} ${item}`, type: "chore" },
});
const onRemote = () => {
  const check = clone(`check-${Math.random().toString(36).slice(2)}`);
  return readAllEvents(check).map((e) => e.data?.title);
};

test("fetchSpecs leaves the tracking ref alone until the sync holds the lock", T, async () => {
  const reader = clone("still");
  const writer = clone("mover");
  await appendEvents([event("mover", "W-40")], { dir: writer, home: join(tmp, "mover-home") });
  const tip = () => git(reader, "rev-parse", "@{u}").trim();
  const before = tip();
  const fetched = await store.fetchSpecs(reader);
  assert.equal(tip(), before);
  assert.equal(git(reader, "for-each-ref", "refs/ops"), "");
  await syncSpecs(reader, { fetched });
  assert.equal(tip(), fetched.sha);
});

test("upstream moving during the id repair deletes nothing on the remote", T, async () => {
  const pc = clone("pc");
  const mac = clone("mac");
  const macHome = join(tmp, "mac-home");
  // runs right after the writer's rebase: the other machine pushes and the tracking ref moves
  const hook = join(pc, ".git", "hooks", "post-rewrite");
  const unix = (p) => p.replaceAll("\\", "/");
  writeFileSync(
    hook,
    `#!/bin/sh\nunset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX\ngit -C "${unix(mac)}" push -q\ngit -C "${unix(pc)}" fetch -q\nrm -f "$0"\n`,
  );
  chmodSync(hook, 0o755);
  await appendEvents([event("pc", "W-50")], {
    dir: pc,
    home: join(tmp, "pc-home"),
    _beforePush: async () => {
      await appendEvents([event("mac", "W-50")], { dir: mac, home: macHome });
      await appendEvents([event("mac", "W-51")], { dir: mac, home: macHome, push: false });
    },
  });
  const titles = onRemote();
  for (const t of ["mac W-50", "mac W-51"]) assert.ok(titles.includes(t), `${t} in ${titles}`);
});

test(
  "a pull that fails after the commit reports saved, and the next sync sends it",
  T,
  async () => {
    const pc = clone("late");
    const other = clone("early");
    const refLock = join(pc, ".git", "refs", "remotes", "origin", "main.lock");
    const r = await appendEvents([event("late", "W-60")], {
      dir: pc,
      home: join(tmp, "late-home"),
      _beforePush: async () => {
        await appendEvents([event("early", "W-61")], { dir: other, home: join(tmp, "early-home") });
        mkdirSync(dirname(refLock), { recursive: true });
        writeFileSync(refLock, ""); // the pull after the rejected push cannot move the ref
      },
    });
    assert.equal(r.pushed, false);
    rmSync(refLock);
    assert.equal((await syncSpecs(pc)).ok, true);
    assert.equal(onRemote().filter((t) => t === "late W-60").length, 1);
  },
);

test("a write that is saved but not sent exits 3 and says not to repeat it", T, async () => {
  const dir = clone("offline");
  git(dir, "remote", "set-url", "origin", join(tmp, "gone.git"));
  const r = await newItem("W-70", { RF_SPECS_DIR: dir, RF_OPS_HOME: join(tmp, "off-home") });
  assert.equal(r.code, 3, r.stderr);
  assert.match(r.stderr, /Saved on this machine, not sent yet\. Don't repeat it\./);
});

test("a write past its deadline appends nothing", T, async () => {
  const dir = clone("slow");
  await assert.rejects(
    appendEvents([event("slow", "W-80")], {
      dir,
      home: join(tmp, "slow-home"),
      deadline: Date.now() - 1,
    }),
    (e) => e.code === "SPECS_BUSY",
  );
  assert.ok(!readAllEvents(dir).some((e) => e.item === "W-80"));
});

test("a read waits out a file being replaced, and says so when it stays missing", T, async () => {
  const dir = clone("flux");
  await appendEvents([event("flux", "W-90")], { dir, home: join(tmp, "flux-home") });
  const expect = await store.trackedEventFiles(dir);
  const file = join(
    dir,
    expect.find((f) => f.startsWith("events/flux/")),
  );
  const text = readFileSync(file, "utf8");
  const said = [];
  const real = process.stderr.write;
  const read = () => readAllEvents(dir, { expect }).some((e) => e.item === "W-90");
  renameSync(file, `${file}.away`);
  const back = spawn(process.execPath, [
    "-e",
    `setTimeout(() => require("node:fs").renameSync(process.argv[1] + ".away", process.argv[1]), 300)`,
    file,
  ]);
  const exited = new Promise((r) => back.once("exit", r));
  assert.ok(read(), "read before the file came back");
  await exited;
  assert.equal(readFileSync(file, "utf8"), text);
  renameSync(file, `${file}.away`);
  process.stderr.write = (s) => said.push(String(s));
  try {
    assert.equal(read(), false);
  } finally {
    process.stderr.write = real;
    renameSync(`${file}.away`, file);
  }
  assert.match(said.join(""), /may be incomplete/);
});

const gone = async (pid) => {
  while (pidAlive(pid)) await new Promise((r) => setTimeout(r, 50));
};

test(
  "a killed holder is waited for while its git runs, and replaced at once after",
  T,
  async () => {
    const ownerFile = join(env.RF_OPS_HOME, "specs.lock", "owner.json");
    const marker = join(tmp, "in-hook");
    const hook = join(env.RF_SPECS_DIR, ".git", "hooks", "pre-push");
    const sh = marker.replaceAll("\\", "/");
    writeFileSync(hook, `#!/bin/sh\nrm -f "$0"\necho x > "${sh}"\nsleep 60\n`);
    chmodSync(hook, 0o755);
    const holder = spawn(
      process.execPath,
      [RF, "item", "new", "--id", "W-70", "--title", "item W-70", "--type", "chore"],
      { env, stdio: "ignore" },
    );
    while (!existsSync(marker)) await new Promise((r) => setTimeout(r, 50));
    const git = JSON.parse(readFileSync(ownerFile, "utf8")).gits?.at(-1);
    holder.kill("SIGKILL");
    await gone(holder.pid);
    try {
      assert.ok(git && pidAlive(git), `git ${git} outlives its holder`);
      await assert.rejects(
        withSpecsLock(() => {}, { home: env.RF_OPS_HOME, waitMs: 1500 }),
        { code: "SPECS_BUSY" },
      );
    } finally {
      if (git && process.platform === "win32")
        spawnSync("taskkill", ["/pid", String(git), "/T", "/F"], { stdio: "ignore" });
      else if (git) process.kill(-git, "SIGKILL");
    }
    await gone(git);
    const started = Date.now();
    const next = await newItem("W-71");
    assert.equal(next.code, 0, next.stderr);
    assert.ok(Date.now() - started < 20000, `${Date.now() - started} ms`);
    for (const id of ["W-70", "W-71"])
      assert.equal(onRemote().filter((t) => t.includes(id)).length, 1, id);
  },
);

test("a waiter paused after judging a holder dead leaves the next holder's lock", T, async (t) => {
  const home = join(tmp, "paused-home");
  const lock = join(home, "specs.lock");
  const DEAD = 999999999;
  const own = (token, pid) => {
    mkdirSync(lock, { recursive: true });
    const owner = { token, pid, host: hostname(), gits: [] };
    writeFileSync(join(lock, "owner.json"), JSON.stringify(owner));
  };
  own("old", DEAD);
  const kill = process.kill.bind(process);
  t.mock.method(process, "kill", (pid, signal) => {
    if (pid !== DEAD) return kill(pid, signal);
    own("new", process.pid); // someone else takes over while this waiter is still judging
    throw Object.assign(new Error("gone"), { code: "ESRCH" });
  });
  await assert.rejects(
    withSpecsLock(() => {}, { home, waitMs: 300 }),
    { code: "SPECS_BUSY" },
  );
  assert.equal(JSON.parse(readFileSync(join(lock, "owner.json"), "utf8")).token, "new");
});
