#!/usr/bin/env node
// Red cases for the verify cap (scripts/lib/verify-seats.mjs, entered by scripts/verify-chain.mjs).
// Real processes hold the seats: each "running verify" is a live child whose pid owns a seat, as the npm script
// shell does in a real `npm run verify`.
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_CAP,
  SEAT_FS,
  SEAT_JUMP_DIR,
  SEAT_QUEUE_DIR,
  formatSeatStatus,
  readSeatQueue,
  readSeatJumps,
  seatTicketName,
  SEAT_HELD_ENV,
  SEAT_TIMEOUT_EXIT_CODE,
  TICKET_STALE_MS,
  enterVerifySeat,
  heldSeatFromEnv,
  maxWaitMs,
  needsSeat,
  readSeats,
  trySeat,
  verifyCap,
  verifyFloor,
} from "./lib/verify-seats.mjs";
import { GB } from "./lib/machine-limits.mjs";
import { bootStamp, pidAlive } from "./lib/mkdir-lock.mjs";
import { REQUIRED_IDS } from "./verify-chain.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const children = [];
after(() => {
  for (const c of children) c.kill();
});

/** A live process standing in for one running verify's npm script shell. */
const holderProcess = () => {
  const c = spawn(process.execPath, ["-e", "setTimeout(() => {}, 600000)"], { stdio: "ignore" });
  children.push(c);
  return c;
};
const tmp = (p) => mkdtempSync(join(tmpdir(), p));
const VERIFY_ENV = { npm_lifecycle_event: "verify" };
/** Tests never read the real process table: no push to watch unless a test names one. */
const NO_WATCH = () => ({ watch: [], how: "none" });

/** A clock that moves only when the gate sleeps: deterministic waits. */
const fakeClock = () => {
  const start = Date.now();
  let t = start;
  return { start, now: () => t, sleep: (ms) => (t += ms) };
};

const enter = (dir, holderPid, extra = {}) => {
  const clock = fakeClock();
  const lines = [];
  const r = enterVerifySeat({
    pushWatch: NO_WATCH,
    env: { ...VERIFY_ENV, RF_VERIFY_CAP_MAX_WAIT_MIN: "1", ...(extra.env ?? {}) },
    dir,
    holder: { pid: holderPid, branch: `chore/h-${holderPid}` },
    now: clock.now,
    sleep: clock.sleep,
    log: (l) => lines.push(l),
    free: extra.free ?? (() => 64 * GB),
    capInfo: () => ({ cap: extra.cap ?? 3, source: "test cap", notes: [] }),
    floorInfo: extra.floorInfo ?? (() => ({ bytes: 0, source: "test floor", notes: [] })),
  });
  return { r, lines, waitedMs: clock.now() - clock.start };
};

test("a 4th concurrent verify waits with a line every 30 s naming the running ones, then is REFUSED with exit 75", () => {
  const dir = tmp("seats-");
  const running = [holderProcess(), holderProcess(), holderProcess()];
  for (const c of running) assert.equal(enter(dir, c.pid).r.ok, true);
  assert.equal(readSeats(dir).length, 3);

  const fourth = holderProcess();
  const { r, lines, waitedMs } = enter(dir, fourth.pid);
  assert.equal(r.ok, false, "the 4th verify must not run");
  assert.equal(r.code, SEAT_TIMEOUT_EXIT_CODE);
  assert.equal(SEAT_TIMEOUT_EXIT_CODE, 75);
  assert.ok(r.reason.includes("REFUSED"), r.reason);
  for (const c of running) assert.ok(r.reason.includes(`pid ${c.pid}`), r.reason);
  assert.ok(waitedMs >= 60_000, `waited the full minute, not ${waitedMs} ms`);
  assert.equal(
    lines.filter((l) => l.includes("waiting for a verify seat")).length,
    2,
    lines.join("\n"),
  );
  assert.ok(lines[0].includes("3 of 3 in use"), lines[0]);
  assert.equal(readSeats(dir).length, 3, "the refused verify left no seat behind");
});

test("a raised cap reaches a verify already waiting: it takes the new seat without restarting (12-02, cap 4 -> 6)", () => {
  // 12-02: limits.json went from verifyCap 4 to 6 while 5 pushes waited. Each had read the cap once at entry, so
  // the queue head kept seeing "4 of 4" and never took seat 5 or 6, and every later waiter stood behind it.
  const dir = tmp("seats-");
  enter(dir, holderProcess().pid, { cap: 1 }); // the machine is full at cap 1
  const clock = fakeClock();
  const lines = [];
  let reads = 0;
  const r = enterVerifySeat({
    env: { ...VERIFY_ENV, RF_VERIFY_CAP_MAX_WAIT_MIN: "5" },
    dir,
    holder: { pid: holderProcess().pid, branch: "chore/raised" },
    now: clock.now,
    sleep: clock.sleep,
    log: (l) => lines.push(l),
    free: () => 64 * GB,
    // limits.json is edited 2 minutes into the wait
    capInfo: () => {
      reads++;
      return clock.now() - clock.start < 120_000
        ? { cap: 1, source: "limits.json verifyCap", notes: [] }
        : { cap: 2, source: "limits.json verifyCap", notes: [] };
    },
    floorInfo: () => ({ bytes: 0, source: "test floor", notes: [] }),
  });
  assert.equal(r.ok, true, `the waiter must take the seat the raise opened:\n${lines.join("\n")}`);
  assert.equal(r.cap, 2);
  assert.ok(reads > 1, "the cap is read again while waiting");
  assert.ok(
    lines.some((l) => /cap changed while waiting: 1 -> 2/.test(l)),
    `the change is logged:\n${lines.join("\n")}`,
  );
  assert.ok(clock.now() - clock.start < 180_000, "taken within a poll or two of the raise");
  assert.equal(readSeats(dir).length, 2);
});

test("a lowered cap reaches a waiting verify too: it keeps waiting at the new cap and names it", () => {
  const dir = tmp("seats-");
  enter(dir, holderProcess().pid, { cap: 2 });
  enter(dir, holderProcess().pid, { cap: 2 }); // 2 running
  const clock = fakeClock();
  const lines = [];
  const r = enterVerifySeat({
    env: { ...VERIFY_ENV, RF_VERIFY_CAP_MAX_WAIT_MIN: "1" },
    dir,
    holder: { pid: holderProcess().pid, branch: "chore/lowered" },
    now: clock.now,
    sleep: clock.sleep,
    log: (l) => lines.push(l),
    free: () => 64 * GB,
    capInfo: () =>
      clock.now() - clock.start < 20_000
        ? { cap: 2, source: "limits.json verifyCap", notes: [] }
        : { cap: 1, source: "limits.json verifyCap", notes: [] },
    floorInfo: () => ({ bytes: 0, source: "test floor", notes: [] }),
  });
  assert.equal(r.ok, false);
  assert.match(r.reason, /cap 1, limits\.json verifyCap/);
  assert.ok(
    lines.some((l) => /cap changed while waiting: 2 -> 1/.test(l)),
    lines.join("\n"),
  );
  assert.equal(readSeats(dir).length, 2);
});

test("a seat above the cap (the cap was lowered while it ran) still counts: 3 running at cap 3 means no 4th", () => {
  const dir = tmp("seats-");
  const [a, b, c] = [holderProcess(), holderProcess(), holderProcess()];
  enter(dir, a.pid, { cap: 4 });
  enter(dir, b.pid, { cap: 4 });
  enter(dir, holderProcess().pid, { cap: 4 });
  enter(dir, c.pid, { cap: 4 });
  rmSync(join(dir, "verify-seat-2.lock"), { recursive: true }); // seats 0, 1 and 3 run on
  const got = trySeat({ dir, cap: 3, holder: { pid: holderProcess().pid } });
  assert.ok(got.busy, "3 live seats at cap 3 must refuse a 4th even though seat index 2 is free");
  assert.equal(got.busy.length, 3);
});

test("RF_VERIFY_CAP_MAX_WAIT_MIN=0 refuses a 4th verify at once", () => {
  const dir = tmp("seats-");
  for (const c of [holderProcess(), holderProcess(), holderProcess()]) enter(dir, c.pid);
  const { r, waitedMs } = enter(dir, holderProcess().pid, {
    env: { RF_VERIFY_CAP_MAX_WAIT_MIN: "0" },
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, 75);
  assert.equal(waitedMs, 0);
  assert.equal(maxWaitMs({ RF_VERIFY_CAP_MAX_WAIT_MIN: "0" }), 0);
  assert.equal(maxWaitMs({}), 60 * 60_000);
  assert.equal(maxWaitMs({ RF_VERIFY_CAP_MAX_WAIT_MIN: "soon" }), 60 * 60_000);
});

test("the 4th verify takes the seat as soon as a running verify exits", () => {
  const dir = tmp("seats-");
  const running = [holderProcess(), holderProcess(), holderProcess()];
  for (const c of running) enter(dir, c.pid);
  const done = running[1];
  done.kill();
  const next = holderProcess().pid;
  const lines = [];
  let got = { busy: [] };
  // The OS needs a moment to drop (and on POSIX reap) the killed pid.
  for (let i = 0; i < 50 && got.busy; i++) {
    spawnSync(process.execPath, ["-e", "setTimeout(()=>{},100)"]);
    got = trySeat({ dir, cap: 3, holder: { pid: next }, log: (l) => lines.push(l) });
  }
  assert.ok(!got.busy, "a dead holder's seat must be freed");
  assert.equal(got.index, 1, "the freed seat is reused");
  assert.ok(
    lines.some((l) => l.includes(`pid ${done.pid}`) && l.includes("exited")),
    lines.join("\n"),
  );
});

test("a second step of the SAME verify (same holder pid) finds its own seat and takes no other", () => {
  const dir = tmp("seats-");
  const shell = holderProcess();
  const first = enter(dir, shell.pid).r;
  enter(dir, holderProcess().pid);
  enter(dir, holderProcess().pid);
  const again = enter(dir, shell.pid).r;
  assert.equal(again.ok, true, "a full machine must not refuse a verify its own seat");
  assert.equal(again.reentrant, true);
  assert.equal(again.index, first.index);
  assert.equal(readSeats(dir).length, 3);
  again.release();
  assert.equal(readSeats(dir).length, 3, "a re-entrant release leaves the first step's seat");
});

test("stale seats are freed: pre-boot holder, over-age holder, ownerless lockdir past the grace", () => {
  const dir = tmp("seats-");
  const live = holderProcess();
  mkdirSync(join(dir, "verify-seat-0.lock"));
  writeFileSync(
    join(dir, "verify-seat-0.lock", "owner.json"),
    JSON.stringify({ pid: live.pid, token: "a", at: Date.now(), bootAt: bootStamp() - 3_600_000 }),
  );
  mkdirSync(join(dir, "verify-seat-1.lock"));
  writeFileSync(
    join(dir, "verify-seat-1.lock", "owner.json"),
    JSON.stringify({
      pid: live.pid,
      token: "b",
      at: Date.now() - 5 * 3_600_000,
      bootAt: bootStamp(),
    }),
  );
  mkdirSync(join(dir, "verify-seat-2.lock"));
  const old = new Date(Date.now() - 10 * 60_000);
  utimesSync(join(dir, "verify-seat-2.lock"), old, old);
  const lines = [];
  const got = trySeat({
    dir,
    cap: 1,
    holder: { pid: holderProcess().pid },
    log: (l) => lines.push(l),
  });
  assert.ok(!got.busy, lines.join("\n"));
  assert.equal(lines.length, 3, lines.join("\n"));
  assert.ok(lines.some((l) => l.includes("predates this boot")));
  assert.ok(lines.some((l) => l.includes("h old")));
  assert.ok(lines.some((l) => l.includes("no readable owner")));
});

test("a fresh ownerless seat (an owner still being written) is NOT broken", () => {
  const dir = tmp("seats-");
  mkdirSync(join(dir, "verify-seat-0.lock"));
  const got = trySeat({ dir, cap: 1, holder: { pid: holderProcess().pid } });
  assert.ok(got.busy, "a seat mid-write counts as held");
});

test("the RAM floor: a seated verify waits for it and, past the max wait, gives its seat back and is refused", () => {
  const dir = tmp("seats-");
  let free = 2 * GB;
  const floorInfo = () => ({ bytes: 6 * GB, source: "test floor 6", notes: [] });
  const { r, lines } = enter(dir, holderProcess().pid, { free: () => free, floorInfo });
  assert.equal(r.ok, false);
  assert.equal(r.code, 75);
  assert.ok(r.reason.includes("6.0 GB"), r.reason);
  assert.ok(
    lines.some((l) => l.includes("waiting for free RAM")),
    lines.join("\n"),
  );
  assert.equal(readSeats(dir).length, 0, "a refused verify gives its seat back");

  let calls = 0;
  const ok = enter(dir, holderProcess().pid, {
    free: () => (++calls > 3 ? 8 * GB : 2 * GB),
    floorInfo,
  });
  assert.equal(ok.r.ok, true, "it starts once the floor is free");
  free = 0;
});

test("cap and floor sources: env, then limits.json, else the default; a bad value is a note, never a block", () => {
  const slot = tmp("heavy-");
  const limits = join(slot, "limits.json");
  const env = { RF_HEAVY_SLOT_DIR: slot };
  assert.deepEqual(verifyCap({ env }), { cap: DEFAULT_CAP, source: "default 3", notes: [] });
  writeFileSync(limits, JSON.stringify({ verifyCap: 2, verifyMinFreeGb: 5 }));
  assert.equal(verifyCap({ env }).cap, 2);
  assert.ok(verifyCap({ env }).source.endsWith("limits.json verifyCap"));
  assert.equal(verifyCap({ env: { ...env, RF_VERIFY_CAP: "4" } }).cap, 4, "env wins");
  const bad = verifyCap({ env: { ...env, RF_VERIFY_CAP: "0" } });
  assert.equal(bad.cap, 2, "a bad env value falls through to limits.json");
  assert.ok(bad.notes[0].includes('RF_VERIFY_CAP="0"'), bad.notes.join());
  writeFileSync(limits, JSON.stringify({ verifyCap: 2.5 }));
  const badFile = verifyCap({ env });
  assert.equal(badFile.cap, 3);
  assert.ok(badFile.notes[0].includes("verifyCap=2.5"), badFile.notes.join());
  writeFileSync(limits, "{not json");
  assert.equal(verifyCap({ env }).cap, 3);
  assert.ok(verifyCap({ env }).notes[0].includes("not valid JSON"));

  writeFileSync(limits, JSON.stringify({ verifyMinFreeGb: 5 }));
  assert.equal(verifyFloor({ env, totalBytes: 64 * GB }).bytes, 5 * GB);
  assert.equal(
    verifyFloor({ env: { ...env, RF_VERIFY_MIN_FREE_GB: "1" }, totalBytes: 64 * GB }).bytes,
    1 * GB,
  );
  rmSync(limits);
  assert.equal(verifyFloor({ env, totalBytes: 64 * GB }).bytes, 8 * GB, "64 GB PC: min(8, 16) = 8");
  assert.equal(verifyFloor({ env, totalBytes: 16 * GB }).bytes, 4 * GB, "16 GB Mac mini: 4");
});

test("an 8 GB machine is never blocked forever: its default floor is 2 GB, under what it frees", () => {
  const slot = tmp("heavy-");
  const floor = verifyFloor({ env: { RF_HEAVY_SLOT_DIR: slot }, totalBytes: 8 * GB });
  assert.equal(floor.bytes, 2 * GB);
  const dir = tmp("seats-");
  const { r } = enter(dir, holderProcess().pid, { free: () => 2.5 * GB, floorInfo: () => floor });
  assert.equal(r.ok, true);
});

test("no seat in CI, with RF_VERIFY_CAP_GATE=off, or outside `npm run verify`", () => {
  assert.equal(needsSeat({ npm_lifecycle_event: "verify" }), true);
  assert.equal(needsSeat({ npm_lifecycle_event: "verify", CI: "true" }), false);
  assert.equal(needsSeat({ npm_lifecycle_event: "verify", RF_VERIFY_CAP_GATE: "off" }), false);
  assert.equal(needsSeat({ npm_lifecycle_event: "test" }), false);
  assert.equal(needsSeat({}), false);
  // A marker alone never switches the seat off: it is checked against a live seat (below).
  assert.equal(needsSeat({ npm_lifecycle_event: "verify", [SEAT_HELD_ENV]: "1:42:t" }), true);
  const dir = tmp("seats-");
  const r = enterVerifySeat({ env: { CI: "true" }, dir });
  assert.equal(r.ok, true);
  assert.equal(r.skipped, "CI");
  assert.equal(readSeats(dir).length, 0);
});

test("the cap boundary, wherever the seats sit: cap-1 live seats leave one free, exactly cap live seats refuse", () => {
  const seatAt = (dir, index, pid) => {
    mkdirSync(join(dir, `verify-seat-${index}.lock`));
    writeFileSync(
      join(dir, `verify-seat-${index}.lock`, "owner.json"),
      JSON.stringify({ pid, token: `t${index}`, at: Date.now(), bootAt: bootStamp() }),
    );
  };
  // cap 2, seats 1 and 5 live (5 is above the cap): exactly cap -> refused, though index 0 is free.
  const full = tmp("seats-");
  seatAt(full, 1, holderProcess().pid);
  seatAt(full, 5, holderProcess().pid);
  const refused = trySeat({ dir: full, cap: 2, holder: { pid: holderProcess().pid } });
  assert.ok(refused.busy, "2 live seats at cap 2 must refuse");
  assert.equal(refused.busy.length, 2);
  assert.equal(existsSync(join(full, "verify-seat-0.lock")), false, "the refused run took no seat");
  // cap 2, one live seat above the cap: cap-1 -> it takes the lowest free index.
  const oneFree = tmp("seats-");
  seatAt(oneFree, 5, holderProcess().pid);
  const got = trySeat({ dir: oneFree, cap: 2, holder: { pid: holderProcess().pid } });
  assert.ok(!got.busy, "1 live seat at cap 2 must leave one free");
  assert.equal(got.index, 0);
  // cap 3, contiguous: 2 live -> runs in seat 2; 3 live -> refused.
  const row = tmp("seats-");
  seatAt(row, 0, holderProcess().pid);
  seatAt(row, 1, holderProcess().pid);
  assert.equal(trySeat({ dir: row, cap: 3, holder: { pid: holderProcess().pid } }).index, 2);
  assert.ok(trySeat({ dir: row, cap: 3, holder: { pid: holderProcess().pid } }).busy);
});

/** enterVerifySeat with the gate's audit pointed at a temp log; returns the stderr lines and the log text. */
const enterAudited = (dir, holderPid, env, auditLog) => {
  const lines = [];
  const r = enterVerifySeat({
    pushWatch: NO_WATCH,
    env: { ...VERIFY_ENV, RF_VERIFY_CAP_MAX_WAIT_MIN: "0", ...env },
    dir,
    holder: { pid: holderPid, branch: "chore/audited" },
    log: (l) => lines.push(l),
    free: () => 64 * GB,
    capInfo: () => ({ cap: 3, source: "test cap", notes: [] }),
    floorInfo: () => ({ bytes: 0, source: "test floor", notes: [] }),
    auditLog,
    gitHead: () => "abc1234",
  });
  return { r, lines, log: existsSync(auditLog) ? readFileSync(auditLog, "utf8") : "" };
};

test("RF_VERIFY_CAP_GATE=off is LOUD: one stderr line and one .git/skip-verify.log line per verify", () => {
  const dir = tmp("seats-");
  const auditLog = join(tmp("git-"), "skip-verify.log");
  const shell = holderProcess().pid;
  const first = enterAudited(dir, shell, { RF_VERIFY_CAP_GATE: "off" }, auditLog);
  assert.equal(first.r.ok, true);
  assert.equal(first.r.skipped, "RF_VERIFY_CAP_GATE=off");
  assert.equal(readSeats(dir).length, 0);
  assert.equal(first.lines.length, 1, first.lines.join("\n"));
  assert.ok(first.lines[0].includes("RF_VERIFY_CAP_GATE=off"), first.lines[0]);
  assert.ok(first.lines[0].includes("NO seat"), first.lines[0]);
  assert.ok(first.lines[0].includes(auditLog), "the line says where it was logged");
  const logged = first.log.trim().split("\n");
  assert.equal(logged.length, 1, first.log);
  // The audit log's own shape: stamp | branch | sha | docs-only=… | reason.
  const fields = logged[0].split(" | ");
  assert.equal(fields.length, 5, logged[0]);
  assert.ok(!Number.isNaN(Date.parse(fields[0])), fields[0]);
  assert.equal(fields[1], "chore/audited");
  assert.equal(fields[2], "abc1234");
  assert.equal(fields[3], "docs-only=no");
  assert.ok(fields[4].includes("RF_VERIFY_CAP_GATE=off") && fields[4].includes(`pid ${shell}`));
  // The next step of the SAME verify (campaign-check, then verify-chain) adds neither line again.
  const second = enterAudited(dir, shell, { RF_VERIFY_CAP_GATE: "off" }, auditLog);
  assert.equal(second.lines.length, 0, second.lines.join("\n"));
  assert.equal(second.log.trim().split("\n").length, 1);
  // Another verify is another line.
  const other = enterAudited(dir, holderProcess().pid, { RF_VERIFY_CAP_GATE: "off" }, auditLog);
  assert.equal(other.lines.length, 1);
  assert.equal(other.log.trim().split("\n").length, 2);
});

test("an inherited RF_VERIFY_SEAT_HELD does not skip the seat: it is ignored OUT LOUD and a seat is taken", () => {
  const dir = tmp("seats-");
  const parent = holderProcess();
  const held = enter(dir, parent.pid).r; // a real seat, owned by `parent`
  const owner = readSeats(dir)[0].owner;
  const dead = spawnSync(process.execPath, ["-e", "0"]).pid;
  const cases = {
    "a bad shape": "yes",
    "the old seat:pid shape": `${held.index + 1}:${parent.pid}`,
    "a seat not owned by that pid": `${held.index + 1}:${holderProcess().pid}:${owner.token}`,
    "a wrong token (a reused pid)": `${held.index + 1}:${parent.pid}:not-the-token`,
    "a seat nobody holds": `3:${parent.pid}:${owner.token}`,
    "an exited pid": `${held.index + 1}:${dead}:${owner.token}`,
  };
  // A seat whose holder exited but is not broken yet: pid and token match, the pid is gone.
  const deadDir = tmp("seats-");
  mkdirSync(join(deadDir, "verify-seat-0.lock"));
  writeFileSync(
    join(deadDir, "verify-seat-0.lock", "owner.json"),
    JSON.stringify({ pid: dead, token: "dt", at: Date.now(), bootAt: bootStamp() }),
  );
  const gone = heldSeatFromEnv({ [SEAT_HELD_ENV]: `1:${dead}:dt` }, deadDir);
  assert.equal(gone.held, false, "a marker naming an exited holder does not count");
  assert.ok(gone.note.includes("exited"), gone.note);
  assert.equal(
    heldSeatFromEnv({ [SEAT_HELD_ENV]: `1:${dead}:dt` }, deadDir, { alive: () => true }).held,
    true,
    "the same marker counts while its holder lives",
  );
  for (const [what, marker] of Object.entries(cases)) {
    const seats = readSeats(dir).length;
    const shell = holderProcess().pid;
    const { r, lines } = enter(dir, shell, { env: { [SEAT_HELD_ENV]: marker } });
    assert.equal(r.ok, true, what);
    assert.equal(r.skipped, undefined, `${what}: must not skip the seat`);
    assert.equal(readSeats(dir).length, seats + 1, `${what}: a seat was taken`);
    assert.ok(
      lines.some((l) => l.includes(SEAT_HELD_ENV) && l.includes("ignored")),
      `${what}: ${lines.join("\n")}`,
    );
    r.release();
  }
});

test("a marker naming the parent's live seat (seat, pid and token) skips quietly and takes no second seat", () => {
  const dir = tmp("seats-");
  const parent = holderProcess();
  const held = enter(dir, parent.pid).r;
  assert.ok(held.marker.startsWith(`${held.index + 1}:${parent.pid}:`), held.marker);
  assert.equal(held.marker.split(":")[2], readSeats(dir)[0].owner.token);
  enter(dir, holderProcess().pid);
  enter(dir, holderProcess().pid); // the machine is now full
  const { r, lines } = enter(dir, holderProcess().pid, { env: { [SEAT_HELD_ENV]: held.marker } });
  assert.equal(r.ok, true);
  assert.ok(r.skipped && r.skipped.includes("inside a seated verify"), String(r.skipped));
  assert.equal(lines.length, 0, lines.join("\n"));
  assert.equal(readSeats(dir).length, 3);
  // A re-entrant step hands out the same marker, so its own children skip too.
  assert.equal(enter(dir, parent.pid).r.marker, held.marker);
});

// The wiring: the real CLI, run as `npm run verify` runs it, refuses a 4th verify before any chain step runs.
const chainFile = () => {
  const d = tmp("seat-chain-");
  const marker = join(d, "ran.txt");
  const f = join(d, "chain.txt");
  const ok = (id) => `${id} | static |  | node -e "process.exit(0)"`;
  writeFileSync(
    f,
    [...REQUIRED_IDS.map(ok), ""].join("\n") +
      `marker | static |  | node -e "require('fs').writeFileSync(process.argv[1], process.env.${SEAT_HELD_ENV} || '')" ${JSON.stringify(marker)}\n`,
  );
  return { f, marker };
};
const runCli = (f, locks, extraEnv = {}) =>
  spawnSync(process.execPath, [join(ROOT, "scripts", "verify-chain.mjs"), "--chain", f], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 180_000, // a gate that waits instead of refusing fails here, never hangs the chain (90 s timed out under load, 12-01)
    env: {
      ...process.env,
      CI: "",
      FULL_VERIFY: "1",
      RF_VERIFY_ALL: "",
      RF_VERIFY_CAP_GATE: "",
      [SEAT_HELD_ENV]: "",
      npm_lifecycle_event: "verify",
      RF_LOCKS_DIR: locks,
      RF_HEAVY_SLOT_DIR: tmp("heavy-"),
      RF_VERIFY_CAP: "3",
      RF_VERIFY_MIN_FREE_GB: "0",
      RF_VERIFY_CAP_MAX_WAIT_MIN: "0",
      ...extraEnv,
    },
  });

test("verify-chain CLI: with 3 verifies running, a 4th exits 75 and runs no step", () => {
  const locks = tmp("cli-locks-");
  for (const c of [holderProcess(), holderProcess(), holderProcess()]) enter(locks, c.pid);
  const { f, marker } = chainFile();
  const r = runCli(f, locks);
  assert.equal(r.status, 75, r.stdout + r.stderr);
  assert.ok(r.stderr.includes("verify-cap: REFUSED"), r.stderr);
  assert.equal(existsSync(marker), false, "no chain step ran");
});

test("verify-chain CLI: with a free seat it runs, the seat is owned by its parent, and steps see the held marker", () => {
  const locks = tmp("cli-locks-");
  for (const c of [holderProcess(), holderProcess()]) enter(locks, c.pid);
  const { f, marker } = chainFile();
  const r = runCli(f, locks);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(r.stdout.includes("verify seat 3 of 3"), r.stdout);
  const mine = readSeats(locks).find((s) => s.index === 2);
  assert.equal(
    readFileSync(marker, "utf8"),
    `3:${process.pid}:${mine.owner.token}`,
    "the step saw RF_VERIFY_SEAT_HELD, bound to the seat's pid and token",
  );
  assert.equal(
    mine.owner.pid,
    process.pid,
    "the seat belongs to the parent (the npm script shell)",
  );
  assert.ok(mine.owner.branch, "the seat names the branch for the wait line");
});

test("verify-chain CLI: --list, CI and a nested run take no seat even when the machine is full", () => {
  const locks = tmp("cli-locks-");
  const parent = enter(locks, holderProcess().pid).r;
  for (const c of [holderProcess(), holderProcess()]) enter(locks, c.pid);
  const { f } = chainFile();
  const ci = runCli(f, locks, { CI: "true" });
  assert.equal(ci.status, 0, ci.stdout + ci.stderr);
  const nested = runCli(f, locks, { [SEAT_HELD_ENV]: parent.marker });
  assert.equal(nested.status, 0, nested.stdout + nested.stderr);
  const inherited = runCli(f, locks, { [SEAT_HELD_ENV]: "1:1:stale" });
  assert.equal(inherited.status, 75, "an inherited marker does not get past a full machine");
  assert.ok(inherited.stderr.includes("ignored"), inherited.stderr);
  const list = spawnSync(
    process.execPath,
    [join(ROOT, "scripts", "verify-chain.mjs"), "--list", "--chain", f],
    {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 90_000,
      env: {
        ...process.env,
        CI: "",
        [SEAT_HELD_ENV]: "",
        npm_lifecycle_event: "verify",
        RF_LOCKS_DIR: locks,
        RF_VERIFY_CAP_MAX_WAIT_MIN: "0",
      },
    },
  );
  assert.equal(list.status, 0, list.stdout + list.stderr);
  assert.equal(readSeats(locks).length, 3);
});

// LOW 2 (R-492): `campaign-check --freshness-only` is the FIRST step of `npm run verify` (before verify-chain), so it
// takes the seat; verify-chain, the next step of the same shell, finds it (re-entrant).
const runFreshness = (locks, extraEnv = {}) =>
  spawnSync(process.execPath, [join(ROOT, "scripts", "campaign-check.mjs"), "--freshness-only"], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 90_000,
    env: {
      ...process.env,
      CI: "",
      RF_VERIFY_CAP_GATE: "",
      [SEAT_HELD_ENV]: "",
      npm_lifecycle_event: "verify",
      RF_LOCKS_DIR: locks,
      RF_HEAVY_SLOT_DIR: tmp("heavy-"),
      RF_VERIFY_CAP: "3",
      RF_VERIFY_MIN_FREE_GB: "0",
      RF_VERIFY_CAP_MAX_WAIT_MIN: "0",
      CAMPAIGN_CHECK_STATUS_DIR: tmp("no-status-"),
      ...extraEnv,
    },
  });

test("campaign-check --freshness-only takes the seat first: on a full machine it exits 75 before any check", () => {
  const locks = tmp("cc-locks-");
  for (const c of [holderProcess(), holderProcess(), holderProcess()]) enter(locks, c.pid);
  const r = runFreshness(locks);
  assert.equal(r.status, 75, r.stdout + r.stderr);
  assert.ok(r.stderr.includes("verify-cap: REFUSED"), r.stderr);
  assert.equal(r.stdout.trim(), "", "no freshness work ran");
});

test("campaign-check --freshness-only holds the seat for its shell; verify-chain next re-enters it", () => {
  const locks = tmp("cc-locks-");
  for (const c of [holderProcess(), holderProcess()]) enter(locks, c.pid);
  runFreshness(locks); // its own exit code depends on this checkout's reports; the seat is what is pinned here
  const mine = readSeats(locks).find((s) => s.owner?.pid === process.pid);
  assert.ok(mine, "campaign-check took a seat owned by its parent shell");
  const { f } = chainFile();
  const chain = runCli(f, locks);
  assert.equal(chain.status, 0, chain.stdout + chain.stderr);
  assert.ok(chain.stdout.includes("already held by this verify"), chain.stdout);
  assert.equal(readSeats(locks).length, 3, "no second seat for the same verify");
});

// A6 (infra review 2026-12-01): lock order is seat THEN heavy slot (verify-chain takes the seat, verify-turbo the
// slot). A verify started INSIDE a heavy-slot hold (`heavy-slot run --label push -- git push`) inverted it: the outer
// slot sat idle while the verify waited up to 60 min for a seat whose holders were queued for that same slot
// (three `push` rows ended exit 1 at 60.2-60.7 min on 12-01). Such a verify must not wait: it is refused at once.
test("a verify started inside a heavy-slot hold is refused AT ONCE when the seats are full (no 60 min idle slot)", () => {
  const dir = tmp("seats-");
  const running = [holderProcess(), holderProcess(), holderProcess()];
  for (const c of running) assert.equal(enter(dir, c.pid).r.ok, true);
  const clock = fakeClock();
  const lines = [];
  const r = enterVerifySeat({
    pushWatch: NO_WATCH,
    env: { ...VERIFY_ENV, RF_VERIFY_CAP_MAX_WAIT_MIN: "60" },
    dir,
    holder: { pid: holderProcess().pid, branch: "chore/inverted" },
    now: clock.now,
    sleep: clock.sleep,
    log: (l) => lines.push(l),
    free: () => 64 * GB,
    capInfo: () => ({ cap: 3, source: "test cap", notes: [] }),
    floorInfo: () => ({ bytes: 0, source: "test floor", notes: [] }),
    outerSlot: () => ({ label: "push", pid: 4242 }),
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, SEAT_TIMEOUT_EXIT_CODE);
  assert.ok(r.reason.includes("lock order"), r.reason);
  assert.ok(r.reason.includes('"push"'), r.reason);
  assert.equal(clock.now() - clock.start, 0, "refused without waiting");
  assert.equal(readSeats(dir).length, 3, "left no seat behind");
});

test("a verify inside a heavy-slot hold still takes a FREE seat (only the wait is refused)", () => {
  const dir = tmp("seats-");
  const clock = fakeClock();
  const r = enterVerifySeat({
    pushWatch: NO_WATCH,
    env: { ...VERIFY_ENV },
    dir,
    holder: { pid: holderProcess().pid, branch: "chore/inverted-free" },
    now: clock.now,
    sleep: clock.sleep,
    log: () => {},
    free: () => 64 * GB,
    capInfo: () => ({ cap: 3, source: "test cap", notes: [] }),
    floorInfo: () => ({ bytes: 0, source: "test floor", notes: [] }),
    outerSlot: () => ({ label: "push", pid: 4242 }),
  });
  assert.equal(r.ok, true);
  assert.equal(readSeats(dir).length, 1);
  r.release();
});

// ---- FIFO seat queue (lead 2026-12-01: bk-20's re-push waited 105 min while later waiters took seats) ----------
/** A waiter's ticket as another (new-code) verify writes it: a live pid, queued `agoMs` ago, heartbeat now. */
const ticketFor = (dir, pid, { agoMs = 5_000, priority, heartbeatAgoMs = 0, branch } = {}) => {
  const q = join(dir, SEAT_QUEUE_DIR);
  mkdirSync(q, { recursive: true });
  const at = Date.now() - agoMs;
  const name = seatTicketName(at, pid, "abc123");
  writeFileSync(
    join(q, name),
    JSON.stringify({
      pid,
      branch: branch ?? `feat/waiter-${pid}`,
      at,
      heartbeatAt: Date.now() - heartbeatAgoMs,
      bootAt: bootStamp(),
      ...(priority ? { priority } : {}),
    }),
  );
  return name;
};
const queueNames = (dir) => {
  try {
    return readdirSync(join(dir, SEAT_QUEUE_DIR)).sort();
  } catch {
    return [];
  }
};
const fill = (dir, n) => {
  for (let i = 0; i < n; i++) assert.equal(enter(dir, holderProcess().pid).r.ok, true);
};

test("FIFO: a new verify does NOT take the one free seat ahead of an older waiter; it waits at position 2 of 2", () => {
  const dir = tmp("seats-fifo-");
  fill(dir, 2); // cap 3: one seat free
  const older = holderProcess();
  const olderTicket = ticketFor(dir, older.pid);
  const { r, lines } = enter(dir, holderProcess().pid);
  assert.equal(r.ok, false, "the later verify must not jump the queue");
  assert.equal(r.code, SEAT_TIMEOUT_EXIT_CODE);
  assert.ok(
    lines.some((l) => l.includes("waiting for a verify seat") && l.includes("position 2 of 2")),
    lines.join("\n"),
  );
  assert.equal(readSeats(dir).length, 2, "the free seat was left for the older waiter");
  assert.deepEqual(queueNames(dir), [olderTicket], "the refused waiter removed its own ticket");
});

test("FIFO: once the older waiter is gone (process exited), the next waiter takes the seat", () => {
  const dir = tmp("seats-fifo-");
  fill(dir, 2);
  const older = holderProcess();
  ticketFor(dir, older.pid);
  older.kill();
  for (let i = 0; i < 50 && pidAlive(older.pid); i++)
    spawnSync(process.execPath, ["-e", "setTimeout(()=>{},100)"]);
  const { r } = enter(dir, holderProcess().pid);
  assert.equal(r.ok, true);
  assert.equal(readSeats(dir).length, 3);
  assert.deepEqual(
    queueNames(dir),
    [],
    "the dead waiter's ticket is reaped and the new one removed",
  );
  r.release();
});

test("FIFO: two free seats admit the SECOND in line too (rank below the free count)", () => {
  const dir = tmp("seats-fifo-");
  fill(dir, 1); // cap 3: two free
  ticketFor(dir, holderProcess().pid);
  const { r } = enter(dir, holderProcess().pid);
  assert.equal(r.ok, true);
  r.release();
});

test("FIFO: a stale ticket (no heartbeat for over 2 min) does not block", () => {
  const dir = tmp("seats-fifo-");
  fill(dir, 2);
  ticketFor(dir, holderProcess().pid, { heartbeatAgoMs: 3 * 60_000 });
  const { r } = enter(dir, holderProcess().pid);
  assert.equal(r.ok, true);
  assert.deepEqual(queueNames(dir), []);
  r.release();
});

// B1606 (12-03): a crash or reboot mid-write leaves a ticket full of NUL bytes. It never parses, so it was skipped
// as "being written" and never removed: 8 such tickets sat in the PC queue after the 12-02 reboots.
test("B1606: an unparsable ticket older than this boot or TICKET_STALE_MS is reaped; a fresh one is left alone", () => {
  const dir = tmp("seats-fifo-");
  const q = join(dir, SEAT_QUEUE_DIR);
  mkdirSync(q, { recursive: true });
  const nul = (name, mtimeMs) => {
    const p = join(q, name);
    writeFileSync(p, Buffer.alloc(118)); // what a crash leaves: the size of a ticket, all NUL bytes
    utimesSync(p, new Date(mtimeMs), new Date(mtimeMs));
  };
  const now = Date.now();
  const boot = now - 30_000; // this boot began 30 s ago
  nul("000000000000001-1-preboot.json", now - 60_000); // before this boot, though under TICKET_STALE_MS old
  nul("000000000000002-2-oldbeat.json", now - TICKET_STALE_MS - 60_000);
  nul("000000000000003-3-writing.json", now); // a writer mid-write: never reaped
  assert.deepEqual(readSeatQueue(dir, { now, boot }), []);
  assert.deepEqual(queueNames(dir), ["000000000000003-3-writing.json"]);
});

test("priority: RF_HEAVY_SLOT_PRIORITY=high goes ahead of an older NORMAL waiter, FIFO behind an older HIGH one", () => {
  const dir = tmp("seats-fifo-");
  fill(dir, 2);
  ticketFor(dir, holderProcess().pid); // older, normal
  const high = enter(dir, holderProcess().pid, { env: { RF_HEAVY_SLOT_PRIORITY: "high" } });
  assert.equal(high.r.ok, true, "high jumps a normal waiter");
  high.r.release();

  const dir2 = tmp("seats-fifo-");
  fill(dir2, 2);
  ticketFor(dir2, holderProcess().pid, { priority: "high" }); // older, high
  const second = enter(dir2, holderProcess().pid, { env: { RF_HEAVY_SLOT_PRIORITY: "high" } });
  assert.equal(second.r.ok, false, "FIFO within the high group");
});

test("priority: a normal ticket queued over 120 min ago counts as high, so a new high waiter queues behind it", () => {
  const dir = tmp("seats-fifo-");
  fill(dir, 2);
  ticketFor(dir, holderProcess().pid, { agoMs: 121 * 60_000 });
  const { r } = enter(dir, holderProcess().pid, { env: { RF_HEAVY_SLOT_PRIORITY: "high" } });
  assert.equal(r.ok, false);
});

test("seat status: holders, then the queue in grant order with each waiter's position and wait", () => {
  const dir = tmp("seats-fifo-");
  fill(dir, 3);
  const a = holderProcess();
  const b = holderProcess();
  ticketFor(dir, a.pid, { agoMs: 10 * 60_000, branch: "feat/first" });
  ticketFor(dir, b.pid, { agoMs: 2 * 60_000, branch: "feat/second" });
  const text = formatSeatStatus({ dir, cap: 3, capSource: "test cap" });
  assert.match(text, /verify seats: 3 of 3 held \(test cap\)/);
  assert.match(
    text,
    new RegExp(`seat queue 1 of 2: pid ${a.pid} on feat/first, waiting 10\.0 min`),
  );
  assert.match(
    text,
    new RegExp(`seat queue 2 of 2: pid ${b.pid} on feat/second, waiting 2\.0 min`),
  );
});

test("heavy-slot status prints the seat section", () => {
  const src = readFileSync(join(ROOT, "scripts", "heavy-slot.mjs"), "utf8");
  assert.match(src, /formatSeatStatus\(/);
});

// ---- seat-lock race (lead 2026-12-01 ~10:05Z: five pushes refused at once with "EPERM ... verify-seat-2.lock") ----
const raceError = (code) =>
  Object.assign(new Error(`${code}: operation not permitted (forced)`), { code });
/** SEAT_FS whose mkdir throws `code` for paths matching `re`, `times` times. */
const racyFs = (re, code, times = Infinity) => {
  let left = times;
  return {
    ...SEAT_FS,
    mkdir: (p) => {
      if (re.test(p) && left-- > 0) throw raceError(code);
      return SEAT_FS.mkdir(p);
    },
  };
};
/** A seat dir whose holder has exited (as after "freed verify seat 1: its holder (pid 12412) has exited"). */
const deadSeat = (dir, index) => {
  const pid = spawnSync(process.execPath, ["-e", ""]).pid;
  const p = join(dir, `verify-seat-${index}.lock`);
  mkdirSync(p, { recursive: true });
  writeFileSync(
    join(p, "owner.json"),
    JSON.stringify({ pid, token: `dead-${index}`, at: Date.now(), bootAt: bootStamp() }),
  );
  return pid;
};

for (const code of ["EPERM", "EBUSY"]) {
  test(`race: ${code} on a seat mkdir means "taken": the next seat is tried, nothing throws`, () => {
    const dir = tmp("seats-race-");
    const got = trySeat({
      dir,
      cap: 3,
      holder: { pid: holderProcess().pid },
      fs: racyFs(/verify-seat-0\.lock$/, code),
    });
    assert.equal(got.index, 1, JSON.stringify(got));
  });
}

test("race: a lost break (rename EPERM while another waiter breaks the dead seat) is not an error", () => {
  const dir = tmp("seats-race-");
  deadSeat(dir, 0);
  const lines = [];
  const got = trySeat({
    dir,
    cap: 2,
    holder: { pid: holderProcess().pid },
    log: (l) => lines.push(l),
    fs: {
      ...SEAT_FS,
      rename: () => {
        throw raceError("EPERM");
      },
    },
  });
  assert.equal(got.index, 1, "the dead seat is skipped, not counted live, and not thrown on");
  assert.ok(
    !lines.some((l) => l.includes("freed")),
    "only the waiter that won the rename says freed",
  );
});

// R-661 P1: trySeat judges a seat dead from a snapshot. Between that snapshot and its break rename, another waiter
// can break the seat and a FRESH verify can take it. The tombstone's owner re-check is the only thing that keeps this
// breaker from deleting the fresh holder's live seat (two verifies on one seat: over the cap).
test("race: a break that finds a FRESH holder on the seat (re-taken after the dead snapshot) gives it back, never over the cap", () => {
  const dir = tmp("seats-race-");
  deadSeat(dir, 0);
  const seat0 = join(dir, "verify-seat-0.lock");
  const fresh = holderProcess();
  let retaken = false;
  const lines = [];
  const got = trySeat({
    dir,
    cap: 1,
    holder: { pid: holderProcess().pid },
    log: (l) => lines.push(l),
    fs: {
      ...SEAT_FS,
      rename: (from, to) => {
        if (!retaken && from === seat0) {
          retaken = true; // just before our break: the seat now belongs to a live verify with a new token
          writeFileSync(
            join(seat0, "owner.json"),
            JSON.stringify({ pid: fresh.pid, token: "fresh", at: Date.now(), bootAt: bootStamp() }),
          );
        }
        return SEAT_FS.rename(from, to);
      },
    },
  });
  assert.ok(retaken, "the injected re-take ran");
  assert.equal(got.index, undefined, `the breaker must not get the seat: ${JSON.stringify(got)}`);
  const seats = readSeats(dir);
  assert.equal(seats.length, 1, "exactly one seat at cap 1");
  assert.equal(seats[0].owner?.token, "fresh", "the fresh holder's seat survives with its token");
  assert.ok(!lines.some((l) => l.includes("freed")), lines.join("\n"));
  assert.deepEqual(
    readdirSync(dir).filter((n) => n.includes(".broken-")),
    [],
    "no tombstone left behind",
  );
});

// R-661 P2: every real wait outlasts TICKET_STALE_MS (2 min); the 10:05Z waits ran 30 to 105 min. A waiter keeps its
// place only through the wait-line heartbeat; without it its ticket is reaped as stale and a newer waiter takes the
// next free seat (the starvation the FIFO queue exists to stop).
test("FIFO: a waiter queued past 2 min of wait lines keeps its place; a newer waiter cannot take the next free seat", () => {
  const dir = tmp("seats-fifo-");
  const held = enter(dir, holderProcess().pid, { cap: 1 }); // the one seat is busy
  assert.equal(held.r.ok, true);
  const clock = fakeClock();
  const seat0 = join(dir, "verify-seat-0.lock");
  const newer = holderProcess();
  const qdir = join(dir, SEAT_QUEUE_DIR);
  let newerName = null;
  let newerAt = 0;
  let released = false;
  const lines = [];
  // The newer waiter, as a second process would act between our polls: it beats its own ticket, and takes a free
  // seat only when it ranks first (the same rule the gate applies).
  const sleep = (ms) => {
    clock.sleep(ms);
    const t = clock.now();
    if (!newerName && t - clock.start >= 30_000) {
      newerAt = t;
      newerName = seatTicketName(t, newer.pid, "newer1");
    }
    if (newerName)
      writeFileSync(
        join(qdir, newerName),
        JSON.stringify({
          pid: newer.pid,
          branch: "feat/newer",
          at: newerAt,
          heartbeatAt: t,
          bootAt: bootStamp(),
        }),
      );
    if (!released && t - clock.start >= 3 * 60_000) {
      released = true;
      held.r.release(); // the running verify finishes after 3 min: one seat frees
    }
    if (newerName && !existsSync(seat0) && readSeatQueue(dir, { now: t })[0]?.name === newerName) {
      mkdirSync(seat0);
      writeFileSync(
        join(seat0, "owner.json"),
        JSON.stringify({ pid: newer.pid, token: "newer", at: Date.now(), bootAt: bootStamp() }),
      );
    }
  };
  const me = holderProcess();
  const r = enterVerifySeat({
    pushWatch: NO_WATCH,
    env: { ...VERIFY_ENV, RF_VERIFY_CAP_MAX_WAIT_MIN: "10" },
    dir,
    holder: { pid: me.pid, branch: "feat/older" },
    now: clock.now,
    sleep,
    log: (l) => lines.push(l),
    free: () => 64 * GB,
    capInfo: () => ({ cap: 1, source: "test cap", notes: [] }),
    floorInfo: () => ({ bytes: 0, source: "test floor", notes: [] }),
    outerSlot: () => null,
    jitter: () => 0,
  });
  assert.ok(released, "the seat was freed during the wait");
  assert.equal(r.ok, true, `the older waiter must take the freed seat:\n${lines.join("\n")}`);
  assert.equal(readSeats(dir)[0]?.owner?.pid, me.pid);
  const late = lines.filter((l) => l.includes("waiting for a verify seat")).slice(-1)[0] ?? "";
  assert.match(late, /queue position 1 of 2/, "still first in line after 2+ min of waiting");
  r.release();
});

test("race: EPERM on the ONLY free seat waits and retries, then seats; the verify never fails on it", () => {
  const dir = tmp("seats-race-");
  const clock = fakeClock();
  const lines = [];
  const r = enterVerifySeat({
    pushWatch: NO_WATCH,
    env: { ...VERIFY_ENV, RF_VERIFY_CAP_MAX_WAIT_MIN: "1" },
    dir,
    holder: { pid: holderProcess().pid, branch: "chore/race" },
    now: clock.now,
    sleep: clock.sleep,
    log: (l) => lines.push(l),
    free: () => 64 * GB,
    capInfo: () => ({ cap: 1, source: "test cap", notes: [] }),
    floorInfo: () => ({ bytes: 0, source: "test floor", notes: [] }),
    fs: racyFs(/verify-seat-0\.lock$/, "EPERM", 3),
  });
  assert.equal(r.ok, true, lines.join("\n"));
  assert.equal(r.index, 0);
  r.release();
});

// R-661 nit 2: EACCES is a real permission fault on the locks folder (libuv maps Windows' sharing and delete-pending
// races to EBUSY / EPERM, not EACCES). Read as "taken", it would make a push wait out the whole cap, then refuse.
for (const code of ["ENOSPC", "EACCES"]) {
  test(`race: a non-race fs error still fails loudly (${code} is not 'taken')`, () => {
    const dir = tmp("seats-race-");
    assert.throws(
      () =>
        trySeat({
          dir,
          cap: 1,
          holder: { pid: holderProcess().pid },
          fs: racyFs(/verify-seat-0\.lock$/, code),
        }),
      new RegExp(code),
    );
  });
}

test("race: 6 real waiters on one freed seat, each with a forced EPERM: all seat in turn, none fails, never two at once", () => {
  const dir = tmp("seats-race-");
  deadSeat(dir, 0); // cap 1: the one seat is held by an exited pid, so every waiter tries to break it at once
  const lib = pathToFileURL(join(ROOT, "scripts", "lib", "verify-seats.mjs")).href;
  const child = join(tmp("seats-race-child-"), "waiter.mjs");
  writeFileSync(
    child,
    `import { SEAT_FS, enterVerifySeat } from ${JSON.stringify(lib)};
let forced = 1;
const fs = { ...SEAT_FS, mkdir: (p) => { if (forced-- > 0) throw Object.assign(new Error("EPERM forced"), { code: "EPERM" }); return SEAT_FS.mkdir(p); } };
const r = enterVerifySeat({
  pushWatch: () => ({ watch: [], how: "none" }),
  env: { npm_lifecycle_event: "verify", RF_VERIFY_CAP_MAX_WAIT_MIN: "1" },
  dir: process.argv[2],
  holder: { pid: process.pid, branch: "chore/race-" + process.pid },
  log: () => {},
  free: () => 64 * 2 ** 30,
  capInfo: () => ({ cap: 1, source: "race test", notes: [] }),
  floorInfo: () => ({ bytes: 0, source: "race test", notes: [] }),
  pollMs: 40,
  outerSlot: () => null,
  fs,
});
if (!r.ok) { console.log(JSON.stringify({ ok: false, code: r.code, reason: r.reason })); process.exit(3); }
const start = Date.now();
const until = start + 250; while (Date.now() < until) {}
const end = Date.now();
r.release();
console.log(JSON.stringify({ ok: true, start, end }));
`,
  );
  const N = 6;
  const procs = Array.from({ length: N }, () =>
    spawn(process.execPath, [child, dir], { stdio: ["ignore", "pipe", "pipe"] }),
  );
  return Promise.all(
    procs.map(
      (p) =>
        new Promise((res) => {
          let out = "";
          let err = "";
          p.stdout.on("data", (d) => (out += d));
          p.stderr.on("data", (d) => (err += d));
          p.on("close", (code) => res({ code, out, err }));
        }),
    ),
  ).then((results) => {
    for (const r of results)
      assert.equal(r.code, 0, `a waiter failed (exit ${r.code}): ${r.out}${r.err}`);
    const spans = results.map((r) => JSON.parse(r.out.trim())).sort((a, b) => a.start - b.start);
    for (let i = 1; i < spans.length; i++)
      assert.ok(
        spans[i].start >= spans[i - 1].end,
        `two waiters held the one seat at once: ${JSON.stringify(spans)}`,
      );
    assert.equal(readSeats(dir).length, 0, "every seat released");
    assert.deepEqual(queueNames(dir), [], "every ticket removed");
  });
});

// ---- seat-jump log (lead 2026-12-01, F-SEAT-3 (c)): trees without the FIFO queue (pre-#4734) took free seats ahead of
// queued waiters. A waiter logs every seat taken, while it queued, by a holder that never had a queue ticket. --------
const jumpFiles = (dir) => {
  try {
    return readdirSync(join(dir, SEAT_JUMP_DIR)).sort();
  } catch {
    return [];
  }
};
const readJump = (dir, name) => JSON.parse(readFileSync(join(dir, SEAT_JUMP_DIR, name), "utf8"));

/**
 * One waiter (`me`, cap 1, a 2 min wait) whose only seat is held by `held` at the start. `during(t, ctx)` runs on every
 * sleep, as other processes act between the waiter's polls. Returns the waiter's result and log lines.
 */
const waitWithOthers = (
  dir,
  during,
  {
    maxWaitMin = "2",
    me = holderProcess(),
    free = () => 64 * GB,
    floorBytes = 0,
    pushWatch = NO_WATCH,
  } = {},
) => {
  const clock = fakeClock();
  const lines = [];
  const sleep = (ms) => {
    clock.sleep(ms);
    during(clock.now(), clock);
  };
  const r = enterVerifySeat({
    env: { ...VERIFY_ENV, RF_VERIFY_CAP_MAX_WAIT_MIN: maxWaitMin },
    dir,
    holder: { pid: me.pid, branch: "feat/queued", cwd: "C:/wt/queued" },
    now: clock.now,
    sleep,
    log: (l) => lines.push(l),
    free,
    capInfo: () => ({ cap: 1, source: "test cap", notes: [] }),
    floorInfo: () => ({ bytes: floorBytes, source: "test floor", notes: [] }),
    outerSlot: () => null,
    jitter: () => 0,
    pushWatch,
  });
  return { r, lines, me, clock };
};
/** Seat 1 taken the way a tree WITHOUT the FIFO code takes it: an owner.json with no `ticket`. */
const takeSeatRaw = (dir, owner) => {
  const seat0 = join(dir, "verify-seat-0.lock");
  mkdirSync(seat0);
  writeFileSync(join(seat0, "owner.json"), JSON.stringify({ bootAt: bootStamp(), ...owner }));
};

test("seat jump: a no-ticket holder that takes the freed seat while a waiter queues is logged ONCE, with its tree, time and the queue head it jumped", () => {
  const dir = tmp("seats-jump-");
  const held = enter(dir, holderProcess().pid, { cap: 1 });
  assert.equal(held.r.ok, true);
  const jumper = holderProcess();
  let jumpAt = 0;
  const { r, lines, me } = waitWithOthers(dir, (t, clock) => {
    if (!jumpAt && t - clock.start >= 30_000) {
      held.r.release();
      jumpAt = t;
      takeSeatRaw(dir, {
        pid: jumper.pid,
        branch: "feat/old-tree",
        cwd: "C:/wt/old-tree",
        token: "jumper-token-1234",
        at: t,
      });
    }
  });
  assert.equal(r.ok, false, "the jumper keeps the only seat, so the waiter is refused");
  const files = jumpFiles(dir);
  assert.equal(files.length, 1, `one jump, recorded once over many polls: ${files}`);
  const j = readJump(dir, files[0]);
  assert.equal(j.pid, jumper.pid);
  assert.equal(j.branch, "feat/old-tree");
  assert.equal(j.cwd, "C:/wt/old-tree");
  assert.equal(j.at, jumpAt);
  assert.equal(j.jumpedHead?.pid, me.pid, "the queue head it jumped is the waiter");
  assert.equal(j.jumpedHead?.branch, "feat/queued");
  assert.equal(j.observedBy, me.pid);
  const said = lines.filter((l) => l.includes("seat jump"));
  assert.equal(said.length, 1, lines.join("\n"));
  assert.match(said[0], new RegExp(`pid ${jumper.pid} on feat/old-tree \\(C:/wt/old-tree\\)`));
  assert.match(said[0], new RegExp(`ahead of pid ${me.pid} on feat/queued`));

  // A second waiter that sees the same holder records nothing new and says nothing.
  const again = waitWithOthers(dir, () => {}, { maxWaitMin: "1" });
  assert.equal(again.r.ok, false);
  assert.deepEqual(jumpFiles(dir), files, "the same jump is never recorded twice");
  assert.equal(
    again.lines.filter((l) => l.includes("seat jump")).length,
    0,
    again.lines.join("\n"),
  );
});

test("seat jump: NOT logged for a holder with a queue ticket, a holder whose pid queued (a #4734 tree), or a seat held before the waiter queued", () => {
  // (a) a seat taken through the FIFO gate carries its ticket in owner.json.
  const a = tmp("seats-jump-");
  const heldA = enter(a, holderProcess().pid, { cap: 1 });
  const fifo = holderProcess();
  let doneA = false;
  const ra = waitWithOthers(a, (t, clock) => {
    if (!doneA && t - clock.start >= 30_000) {
      doneA = true;
      heldA.r.release();
      takeSeatRaw(a, {
        pid: fifo.pid,
        token: "fifo-tok",
        at: t,
        ticket: "000000000000001-1-x.json",
      });
    }
  });
  assert.equal(ra.r.ok, false);
  assert.deepEqual(jumpFiles(a), [], "a holder with a ticket is not a jump");

  // (b) a #4734-era tree: it queued (its ticket was seen) but its owner.json has no `ticket` field.
  const b = tmp("seats-jump-");
  const heldB = enter(b, holderProcess().pid, { cap: 1 });
  const old = holderProcess();
  let ticketB = null;
  let seatedB = false;
  const rb = waitWithOthers(b, (t, clock) => {
    if (!ticketB && t - clock.start >= 10_000) {
      ticketB = seatTicketName(t, old.pid, "old4734");
      mkdirSync(join(b, SEAT_QUEUE_DIR), { recursive: true });
      writeFileSync(
        join(b, SEAT_QUEUE_DIR, ticketB),
        JSON.stringify({
          pid: old.pid,
          at: t,
          heartbeatAt: t,
          bootAt: bootStamp(),
          priority: "high",
        }),
      );
    }
    if (ticketB && !seatedB && t - clock.start >= 30_000) {
      seatedB = true;
      heldB.r.release();
      rmSync(join(b, SEAT_QUEUE_DIR, ticketB), { force: true });
      takeSeatRaw(b, { pid: old.pid, token: "old-tok", at: t });
    }
  });
  assert.equal(rb.r.ok, false);
  assert.deepEqual(jumpFiles(b), [], "a holder whose pid was in the queue is not a jump");

  // (c) a no-ticket seat held since BEFORE the waiter queued jumped nobody.
  const c = tmp("seats-jump-");
  takeSeatRaw(c, { pid: holderProcess().pid, token: "early-tok", at: Date.now() - 60_000 });
  const rc = waitWithOthers(c, () => {}, { maxWaitMin: "1" });
  assert.equal(rc.r.ok, false);
  assert.deepEqual(jumpFiles(c), [], "a seat older than the waiter's ticket is not a jump");
});

test("seat jump: a seat taken through the gate records its queue ticket in owner.json", () => {
  const dir = tmp("seats-jump-");
  const me = holderProcess();
  const { r } = enter(dir, me.pid);
  assert.equal(r.ok, true);
  const owner = readSeats(dir)[0]?.owner;
  assert.match(owner?.ticket ?? "", new RegExp(`^\\d{15}-${me.pid}-[0-9a-f]{8}\\.json$`));
  r.release();
});

test("seat jump: `heavy-slot status` counts them (last 24 h and total) and names the newest; none says none", () => {
  const dir = tmp("seats-jump-");
  assert.match(
    formatSeatStatus({ dir, cap: 3, capSource: "test cap" }),
    /verify seat jumps \(holders with no queue ticket\): none/,
  );
  const jd = join(dir, SEAT_JUMP_DIR);
  mkdirSync(jd, { recursive: true });
  const now = Date.now();
  const plant = (agoMs, pid, branch) => {
    const at = now - agoMs;
    writeFileSync(
      join(jd, `${String(at).padStart(15, "0")}-tok${pid}.json`),
      JSON.stringify({
        at,
        pid,
        branch,
        cwd: `C:/wt/${branch}`,
        jumpedHead: { pid: 7, branch: "feat/head" },
      }),
    );
  };
  plant(2 * 86_400_000, 11, "old-a");
  plant(3 * 3_600_000, 12, "old-b");
  plant(60_000, 13, "old-c");
  const text = formatSeatStatus({ dir, cap: 3, capSource: "test cap", now });
  assert.match(
    text,
    /verify seat jumps \(holders with no queue ticket\): 2 in the last 24 h, 3 total/,
  );
  assert.match(
    text,
    /last: pid 13 on old-c \(C:\/wt\/old-c\) at \d\d:\d\d:\d\dZ, ahead of pid 7 on feat\/head/,
  );
  assert.deepEqual(
    readSeatJumps(dir).map((j) => j.pid),
    [11, 12, 13],
    "oldest first",
  );
});

test("seat jump: records older than 7 days are pruned when a new one is written", () => {
  const dir = tmp("seats-jump-");
  const jd = join(dir, SEAT_JUMP_DIR);
  mkdirSync(jd, { recursive: true });
  const oldAt = Date.now() - 8 * 86_400_000;
  const oldName = `${String(oldAt).padStart(15, "0")}-tokold.json`;
  writeFileSync(join(jd, oldName), JSON.stringify({ at: oldAt, pid: 1 }));
  const held = enter(dir, holderProcess().pid, { cap: 1 });
  const jumper = holderProcess();
  let done = false;
  waitWithOthers(
    dir,
    (t, clock) => {
      if (!done && t - clock.start >= 30_000) {
        done = true;
        held.r.release();
        takeSeatRaw(dir, { pid: jumper.pid, token: "jumper-token-9999", at: t });
      }
    },
    { maxWaitMin: "1" },
  );
  const files = jumpFiles(dir);
  assert.equal(files.length, 1, files.join(","));
  assert.notEqual(files[0], oldName);
});

// ---- the wait is a no-progress timeout (lead 2026-12-02: pc-5 refused twice at ~60 min, 12-deep queue) ----------
// With 4 seats held 20-60 min each and 15 waiters, a fixed 60 min from enqueue refused every waiter past about
// position 5, and its retry started at the back. The wait now ends only when this waiter's place has not improved
// for the whole RF_VERIFY_CAP_MAX_WAIT_MIN.
/** Point seat 1's owner at a pid that has exited (the holder's verify ended). */
const killSeat = (dir) => {
  const owner = join(dir, "verify-seat-0.lock", "owner.json");
  const o = JSON.parse(readFileSync(owner, "utf8"));
  writeFileSync(owner, JSON.stringify({ ...o, pid: spawnSync(process.execPath, ["-e", ""]).pid }));
};
/** The queue head's ticket, heartbeat kept current on the fake clock as its live process would. */
const headTicket = (dir, pid, at, beatAt) => {
  const q = join(dir, SEAT_QUEUE_DIR);
  mkdirSync(q, { recursive: true });
  const name = seatTicketName(at, pid, "head01");
  writeFileSync(
    join(q, name),
    JSON.stringify({ pid, branch: "feat/head", at, heartbeatAt: beatAt, bootAt: bootStamp() }),
  );
  return name;
};

test("REG-B1583 race: the waiter that frees a dead seat leaves it to the queue head, keeps its ticket, and is seated next even past the old deadline", () => {
  const dir = tmp("seats-progress-");
  const held = enter(dir, holderProcess().pid, { cap: 1 });
  assert.equal(held.r.ok, true);
  const head = holderProcess();
  const me = holderProcess();
  const headAt = Date.now() - 5_000; // queued before the waiter under test
  let ticket = headTicket(dir, head.pid, headAt, Date.now());
  let step = 1;
  const seen = {};
  const { r, lines, clock } = waitWithOthers(
    dir,
    (t, c) => {
      const s = t - c.start;
      if (step === 1 && ticket) headTicket(dir, head.pid, headAt, t);
      if (step === 1 && s >= 50_000) {
        killSeat(dir); // seat 1's verify ends; the waiter's next poll breaks the seat
        step = 2;
      } else if (step === 2) {
        // The waiter's poll broke the seat. It is 2nd in line, so the seat must still be free for the head.
        seen.freeAfterBreak = readSeats(dir).length === 0;
        seen.waiterTicketKept = queueNames(dir).some((n) => n.includes(`-${me.pid}-`));
        rmSync(join(dir, SEAT_QUEUE_DIR, ticket), { force: true });
        ticket = null;
        takeSeatRaw(dir, {
          pid: head.pid,
          branch: "feat/head",
          token: "head-token",
          at: t,
          ticket: "head",
        });
        step = 3;
      } else if (step === 3 && s >= 100_000) {
        killSeat(dir); // the head's verify ends 100 s in: past the old 60 s deadline from enqueue
        step = 4;
      }
    },
    { maxWaitMin: "1", me },
  );
  assert.ok(
    lines.some((l) => /freed verify seat 1: its holder \(pid \d+\) has exited/.test(l)),
    lines.join("\n"),
  );
  assert.equal(
    seen.freeAfterBreak,
    true,
    "the breaker (2nd in line) must not take the head's seat",
  );
  assert.equal(
    seen.waiterTicketKept,
    true,
    "the waiter keeps its ticket after losing the seat to the head",
  );
  assert.equal(
    r.ok,
    true,
    `moving up the queue must not be refused: ${r.reason}\n${lines.join("\n")}`,
  );
  assert.ok(clock.now() - clock.start >= 100_000, "seated only after the head's verify ended");
  assert.equal(readSeats(dir)[0]?.owner?.pid, me.pid);
  assert.deepEqual(queueNames(dir), [], "seated: out of the queue");
  r.release();
});

test("REG-B1583 the no-progress timeout still refuses a waiter whose place never improves, after the full wait", () => {
  const dir = tmp("seats-progress-");
  assert.equal(enter(dir, holderProcess().pid, { cap: 1 }).r.ok, true);
  const head = holderProcess();
  const headAt = Date.now() - 5_000;
  const { r, clock } = waitWithOthers(dir, (t) => headTicket(dir, head.pid, headAt, t), {
    maxWaitMin: "1",
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, SEAT_TIMEOUT_EXIT_CODE);
  assert.match(r.reason, /no move in the seat queue for 60 s/);
  const waited = clock.now() - clock.start;
  assert.ok(waited >= 60_000 && waited < 70_000, `refused after the full minute, not ${waited} ms`);
});

// R-879 F1: only a move past a ticket queued BEFORE this waiter is progress. A priority ticket that joins ahead and
// then leaves (it took the seat, or gave up) restores the waiter's place without the waiter ever moving.
const priorityTicket = (dir, pid, at, beatAt) => {
  const q = join(dir, SEAT_QUEUE_DIR);
  mkdirSync(q, { recursive: true });
  const name = seatTicketName(at, pid, "prio01");
  writeFileSync(
    join(q, name),
    JSON.stringify({
      pid,
      branch: "feat/prio",
      at,
      heartbeatAt: beatAt,
      bootAt: bootStamp(),
      priority: "high",
    }),
  );
  return name;
};

test("REG-B1583 join then leave: a priority ticket that jumps ahead and leaves is not progress (refused at 60 s, not 100 s)", () => {
  const dir = tmp("seats-progress-");
  assert.equal(enter(dir, holderProcess().pid, { cap: 1 }).r.ok, true);
  const prio = holderProcess();
  let name = null;
  const { r, clock } = waitWithOthers(
    dir,
    (t, c) => {
      const s = t - c.start;
      if (s >= 30_000 && s < 40_000)
        name = priorityTicket(dir, prio.pid, t, t); // joins ahead at 30 s
      else if (name && s >= 40_000) {
        rmSync(join(dir, SEAT_QUEUE_DIR, name), { force: true }); // and leaves at 40 s
        name = null;
      }
    },
    { maxWaitMin: "1" },
  );
  assert.equal(r.ok, false);
  const waited = clock.now() - clock.start;
  assert.ok(waited >= 60_000 && waited < 70_000, `refused at the full minute, not ${waited} ms`);
});

test("REG-B1583 steady priority stream: tickets that keep joining ahead and leaving never extend the wait", () => {
  const dir = tmp("seats-progress-");
  assert.equal(enter(dir, holderProcess().pid, { cap: 1 }).r.ok, true);
  const prio = holderProcess();
  let name = null;
  const { r, clock } = waitWithOthers(
    dir,
    (t) => {
      if (name) {
        rmSync(join(dir, SEAT_QUEUE_DIR, name), { force: true });
        name = null;
      } else name = priorityTicket(dir, prio.pid, t, t); // a new priority waiter every other poll, for ever
    },
    { maxWaitMin: "1" },
  );
  assert.equal(r.ok, false, "bounded while priority traffic lasts");
  const waited = clock.now() - clock.start;
  assert.ok(waited >= 60_000 && waited < 70_000, `refused at the full minute, not ${waited} ms`);
});

test("REG-B1583 the RAM-floor wait gets its own full span once seated, after a long seat wait", () => {
  const dir = tmp("seats-floor-");
  const held = enter(dir, holderProcess().pid, { cap: 1 });
  assert.equal(held.r.ok, true);
  const head = holderProcess();
  const me = holderProcess();
  const headAt = Date.now() - 5_000;
  let ticket = headTicket(dir, head.pid, headAt, Date.now());
  let seatedAt = null;
  let step = 1;
  const { r, clock } = waitWithOthers(
    dir,
    (t, c) => {
      const s = t - c.start;
      if (ticket) headTicket(dir, head.pid, headAt, t);
      if (step === 1 && s >= 50_000) {
        rmSync(join(dir, SEAT_QUEUE_DIR, ticket), { force: true }); // the head gives up: the waiter moves up
        ticket = null;
        step = 2;
      } else if (step === 2 && s >= 100_000) {
        killSeat(dir); // seat 1 frees at 100 s, past the old enqueue deadline
        step = 3;
      } else if (step === 3 && !seatedAt && readSeats(dir)[0]?.owner?.pid === me.pid) seatedAt = t;
    },
    { maxWaitMin: "1", me, free: () => 1 * GB, floorBytes: 2 * GB },
  );
  assert.equal(r.ok, false);
  assert.match(r.reason, /free RAM/);
  assert.ok(seatedAt, "the waiter was seated before the floor wait");
  const floorWait = clock.now() - seatedAt;
  assert.ok(floorWait >= 55_000, `the floor wait had its own minute, not ${floorWait} ms`);
  assert.equal(readSeats(dir).length, 0, "a refused floor wait releases the seat");
});

test("REG-B1583 queued-earlier filter: a later priority ticket ahead from the first poll leaving is not a move", () => {
  const dir = tmp("seats-earlier-");
  const held = enter(dir, holderProcess().pid, { cap: 1 });
  assert.equal(held.r.ok, true);
  const head = holderProcess();
  const prio = holderProcess();
  const headAt = Date.now() - 5_000; // queued before the waiter: stays ahead throughout
  const prioAt = Date.now() + 10_000; // named AFTER the waiter's ticket, but ahead (priority) from the first poll
  headTicket(dir, head.pid, headAt, Date.now());
  let prioTicket = priorityTicket(dir, prio.pid, prioAt, Date.now());
  const { r, clock } = waitWithOthers(
    dir,
    (t, c) => {
      headTicket(dir, head.pid, headAt, t);
      if (prioTicket && t - c.start >= 30_000) {
        rmSync(join(dir, SEAT_QUEUE_DIR, prioTicket), { force: true }); // leaves: the rank drops, no one earlier moved
        prioTicket = null;
      } else if (prioTicket) priorityTicket(dir, prio.pid, prioAt, t);
    },
    { maxWaitMin: "1" },
  );
  assert.equal(r.ok, false);
  assert.match(r.reason, /no move in the seat queue/);
  const waited = clock.now() - clock.start;
  assert.ok(
    waited >= 60_000 && waited < 70_000,
    `refused at the full minute (the later ticket's exit restarted nothing), not ${waited} ms`,
  );
});

// Orphaned waiters (lead 12-02): stopping a backgrounded `git push` left its pre-push verify queued, holding a
// ticket. The ticket's own pid (the npm script shell) stays alive in an orphan, so only the push itself tells.
const { pushWatchFor, pushGone, parseCimProcesses, parsePsProcesses, listProcesses, WINDOW_MS } =
  await import("./lib/push-watch.mjs");
/** A pid that has exited. */
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;
/** Kill a test process and wait (real time) until the pid reads dead. */
const killNow = (c) => {
  c.kill();
  const until = Date.now() + 10_000;
  while (pidAlive(c.pid) && Date.now() < until);
};

test("REG-B1588 a waiter whose git push is gone drops its ticket and stops (a stopped background push)", () => {
  const dir = tmp("seats-orphan-");
  const held = enter(dir, holderProcess().pid, { cap: 1 });
  assert.equal(held.r.ok, true);
  const git = holderProcess(); // stands in for the `git push` that started this verify
  let watchedInTicket = null;
  let killedAt = null;
  const { r, clock, me } = waitWithOthers(
    dir,
    (t, c) => {
      if (killedAt) return;
      const mine = readSeatQueue(dir).find((q) => q.pid !== held.me?.pid && Array.isArray(q.watch));
      if (mine) watchedInTicket = mine.watch;
      if (t - c.start >= 30_000) {
        killNow(git); // TaskStop: the push dies, the hook's npm shell (the ticket pid) lives on
        killedAt = t;
      }
    },
    { pushWatch: () => ({ watch: [{ pid: git.pid, createdMs: Date.now() }], how: "window" }) },
  );
  assert.equal(r.ok, false);
  assert.equal(r.code, SEAT_TIMEOUT_EXIT_CODE);
  assert.match(r.reason, /git push .*is gone/);
  assert.match(r.reason, new RegExp(String(git.pid)));
  const stopped = clock.now() - killedAt;
  assert.ok(
    stopped < 5_000,
    `stopped on the next poll after the push died, not ${stopped} ms later`,
  );
  assert.deepEqual(
    (watchedInTicket ?? []).map((w) => w.pid),
    [git.pid],
    "the ticket names the push it watches, so other waiters can reap it",
  );
  assert.equal(
    readSeatQueue(dir).filter((q) => q.pid === me.pid).length,
    0,
    "the orphan's ticket is gone",
  );
});

test("REG-B1588 a waiter whose git push is alive keeps waiting", () => {
  const dir = tmp("seats-orphan-live-");
  const held = enter(dir, holderProcess().pid, { cap: 1 });
  assert.equal(held.r.ok, true);
  const git = holderProcess();
  const { r, clock } = waitWithOthers(dir, () => {}, {
    maxWaitMin: "1",
    pushWatch: () => ({ watch: [{ pid: git.pid }], how: "window" }),
  });
  assert.equal(r.ok, false);
  assert.match(r.reason, /no move in the seat queue/);
  assert.ok(clock.now() - clock.start >= 60_000, "the normal no-progress refusal, not a stop");
});

test("REG-B1588 the queue reaps a ticket whose watched pushes are all gone, though its own pid lives", () => {
  const dir = tmp("seats-orphan-sweep-");
  const q = join(dir, SEAT_QUEUE_DIR);
  mkdirSync(q, { recursive: true });
  const shell = holderProcess(); // the orphaned npm script shell: alive
  const live = holderProcess();
  const now = Date.now();
  const write = (rand, watch) => {
    const name = seatTicketName(now, shell.pid, rand);
    const t = { pid: shell.pid, branch: "feat/x", at: now, heartbeatAt: now, bootAt: bootStamp() };
    writeFileSync(join(q, name), JSON.stringify(watch ? { ...t, watch } : t));
    return name;
  };
  const orphan = write("orphan1", [{ pid: deadPid() }, { pid: deadPid() }]);
  const oneLive = write("onelive", [{ pid: deadPid() }, { pid: live.pid }]);
  const noWatch = write("nowatch", null);
  const names = readSeatQueue(dir, { now }).map((t) => t.name);
  assert.ok(!names.includes(orphan), "every watched push gone: reaped");
  assert.ok(!existsSync(join(q, orphan)), "the orphan's file is removed");
  assert.ok(names.includes(oneLive), "one watched push alive: kept (two pushes in one window)");
  assert.ok(names.includes(noWatch), "no watch (a hand-run verify, or an older tree): kept");
});

test("push-watch: the hook's push is found through a husky hop, exactly through a plain hook, never for a hand-run verify", () => {
  const T = 1_800_000_000_000;
  const proc = (pid, ppid, name, cmd, createdMs = T - 60_000) => ({
    pid,
    ppid,
    name,
    cmd,
    createdMs,
  });
  const pushA = proc(50, 40, "git.exe", "git.exe push -u origin feat/a", T - 1_000);
  const pushB = proc(51, 41, "git.exe", "git.exe push origin feat/b", T - 4_000);
  const old = proc(52, 42, "git.exe", "git.exe push origin feat/old", T - WINDOW_MS - 1);
  const fetch = proc(53, 43, "git.exe", "git.exe fetch origin", T - 500);
  const husky = [
    proc(100, 101, "cmd.exe", "cmd /d /s /c node scripts/verify-chain.mjs"),
    proc(101, 102, "node.exe", "npm run verify"),
    proc(102, 999, "sh.exe", "sh.exe -e .husky/pre-push origin https://x", T), // 999: the MSYS hop, gone
  ];
  assert.deepEqual(pushWatchFor({ startPid: 100, processes: [...husky, pushA, old, fetch] }), {
    watch: [{ pid: 50, createdMs: T - 1_000 }],
    how: "window",
  });
  assert.deepEqual(
    pushWatchFor({ startPid: 100, processes: [...husky, pushA, pushB] }).watch.map((w) => w.pid),
    [50, 51],
    "two pushes inside the window: both watched",
  );
  const plain = [
    proc(200, 201, "node", "node verify"),
    proc(201, 202, "sh", "sh .git/hooks/pre-push origin"),
    proc(202, 1, "git", "git push origin feat/c"),
  ];
  assert.deepEqual(pushWatchFor({ startPid: 200, processes: [...plain, pushA] }), {
    watch: [{ pid: 202, createdMs: T - 60_000 }],
    how: "parent",
  });
  const byHand = [
    proc(300, 301, "node.exe", "npm run verify"),
    proc(301, 999, "bash.exe", "bash", T),
  ];
  assert.deepEqual(pushWatchFor({ startPid: 300, processes: [...byHand, pushA] }), {
    watch: [],
    how: "none",
  });
  assert.deepEqual(pushWatchFor({ startPid: 400, processes: [] }), { watch: [], how: "none" });
});

test("push-watch: pushGone only when there is a watch and every pid is dead", () => {
  const alive = (pid) => pid === 7;
  assert.equal(pushGone([], alive), false);
  assert.equal(pushGone(undefined, alive), false);
  assert.equal(pushGone([{ pid: 5 }, { pid: 6 }], alive), true);
  assert.equal(pushGone([{ pid: 5 }, { pid: 7 }], alive), false);
});

test("push-watch: the CIM and ps tables parse, and a failed read watches nothing", () => {
  const cim = JSON.stringify([
    { ProcessId: 9, ParentProcessId: 8, Name: "git.exe", CommandLine: "git push", c: 1_000 },
    { ProcessId: 8, ParentProcessId: 0, Name: "System", CommandLine: null, c: 5 },
  ]);
  assert.deepEqual(parseCimProcesses(cim)[0], {
    pid: 9,
    ppid: 8,
    name: "git.exe",
    cmd: "git push",
    createdMs: 1_000,
  });
  assert.equal(parseCimProcesses(JSON.stringify({ ProcessId: 1, ParentProcessId: 0 })).length, 1);
  const ps = parsePsProcesses(
    "  42    1 1-02:03:04 git  git push origin x\n  43   42      05:06 sh   sh .husky/pre-push\n",
    10_000_000_000,
  );
  assert.deepEqual(
    ps.map((p) => [p.pid, p.ppid, p.name, p.cmd, p.createdMs]),
    [
      [42, 1, "git", "git push origin x", 10_000_000_000 - (86_400 + 7_384) * 1_000],
      [43, 42, "sh", "sh .husky/pre-push", 10_000_000_000 - 306_000],
    ],
  );
  const failing = () => ({ status: 1, stdout: "" });
  assert.deepEqual(listProcesses({ platform: "win32", run: failing }), []);
  assert.deepEqual(
    listProcesses({ platform: "linux", run: () => ({ error: new Error("x") }) }),
    [],
  );
});
