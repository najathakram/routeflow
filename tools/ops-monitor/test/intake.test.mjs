// W-1508 PR-G: the tester report form, the pure and store parts (lib/intake.mjs). The HTTP side is
// in report-server.test.mjs. Wording: every string asserted here is typed from the SA-C words file.
import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  statSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  TESTER_COOKIE_NAME,
  clearTesterCookie,
  hashPassword,
  sessionPayload,
  signSession,
  testerCookie,
  verifySession,
} from "../lib/auth.mjs";
import {
  ACKED_RETENTION_DAYS,
  INBOX_CAP,
  INBOX_MAX_BYTES,
  REPORTS_PER_DAY,
  REPORTS_PER_HOUR,
  UPLOADS_PER_HOUR,
  createIntakeStore,
  escapeHtml,
  foldStatus,
  parseTesters,
  renderLoginPage,
  renderMinePage,
  renderReportPage,
  routeScope,
  sniffImage,
} from "../lib/intake.mjs";
import { SYMPTOM_MAX } from "../lib/triage.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SECRET = "ab".repeat(32);
const T0 = Date.parse("2026-11-29T10:00:00Z");
const HOUR = 3600_000;

const WORDS = {
  refuseLimit: "You've sent a lot of reports for now. Try again in an hour.",
  refuseUploadLimit: "You've added a lot of pictures for now. Try again in an hour.",
  inboxFull: "We can't take new reports right now. Try again later.",
  maskDown: "We couldn't save your report. Try again in a few minutes.",
};

const tmp = () => mkdtempSync(join(tmpdir(), "intake-"));
const decode = (h) =>
  h
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
const good = (over = {}) => ({
  title: "Cannot save order",
  doing: "Saving an order",
  happened: "Nothing happened",
  expected: "It saves",
  page: "https://app.example.com/orders",
  signedInAs: "staff",
  device: "computer",
  severity: "stops",
  files: [],
  ...over,
});
function mkStore(over = {}) {
  const clock = { t: T0 };
  const dir = over.dir ?? tmp();
  const store = createIntakeStore({
    dir,
    ...(over.maxBytes ? { maxBytes: over.maxBytes } : {}),
    ...(over.writeFile ? { writeFile: over.writeFile } : {}),
    now: () => clock.t,
    names: over.names ?? (() => ({ names: ["acme"], error: null })),
  });
  return { store, clock, dir };
}
const reportFiles = (dir) =>
  existsSync(join(dir, "reports")) ? readdirSync(join(dir, "reports")) : [];

// ── scope ───────────────────────────────────────────────────────────────────────────────────────
test("routeScope: the tester table, the pull table, and everything else is the board", () => {
  for (const p of [
    "/report",
    "/report/upload",
    "/report/mine",
    "/report/login",
    "/report/logout",
    "/report.css",
    "/report.js",
    `/report/file/${"a".repeat(32)}`,
  ])
    assert.equal(routeScope(p), "tester", p);
  for (const p of ["/api/intake", "/api/intake/ack"]) assert.equal(routeScope(p), "pull", p);
  for (const p of [
    "/",
    "/login",
    "/logout",
    "/app.js",
    "/app.css",
    "/sse",
    "/api/snapshot",
    "/api/health",
    "/api/intake/x",
    "/api/other",
    "/hooks/github",
    "/reporting",
    "/nope",
  ])
    assert.equal(routeScope(p), "board", p);
  // the form's own prefix never falls through to the board: unknown names are refused at its door
  for (const p of ["/report/admin", "/report/", "/report/file/../x", "/report.map"])
    assert.equal(routeScope(p), "tester", p);
});

// ── config ──────────────────────────────────────────────────────────────────────────────────────
test("parseTesters: a good list, and every bad shape turns the form off", () => {
  const h = hashPassword("a tester password");
  const ok = parseTesters(JSON.stringify([{ member: "tester-1", passwordHash: h }]));
  assert.equal(ok.error, null);
  assert.deepEqual(ok.testers, [{ member: "tester-1", passwordHash: h }]);
  assert.deepEqual(parseTesters(undefined), { testers: [], error: null });
  assert.deepEqual(parseTesters(""), { testers: [], error: null });
  assert.deepEqual(parseTesters("[]"), { testers: [], error: null });
  for (const bad of [
    "{not json",
    '{"member":"tester-1"}',
    '"text"',
    JSON.stringify([{ passwordHash: h }]),
    JSON.stringify([{ member: 7, passwordHash: h }]),
    JSON.stringify([{ member: "tester-1" }]),
    JSON.stringify([{ member: "tester-1", passwordHash: "plain" }]),
    JSON.stringify([{ member: "tester-1", passwordHash: h }, { member: "tester-2" }]),
    JSON.stringify([
      { member: "tester-1", passwordHash: h },
      { member: "TESTER-1", passwordHash: h },
    ]),
  ]) {
    const r = parseTesters(bad);
    assert.deepEqual(r.testers, [], bad);
    assert.equal(typeof r.error, "string", bad);
    assert.ok(!r.error.includes(h), "the error never echoes the value");
  }
});

// ── pictures: decided by the first bytes ────────────────────────────────────────────────────────
test("sniffImage: PNG, JPEG and WebP by signature only", () => {
  assert.equal(
    sniffImage(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2])),
    "png",
  );
  assert.equal(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10])), "jpg");
  assert.equal(
    sniffImage(Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 ")])),
    "webp",
  );
  for (const bad of [
    Buffer.from("<!doctype html><html></html>"),
    Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
    Buffer.from("GIF89a....."),
    Buffer.from("%PDF-1.7"),
    Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WAVEfmt ")]),
    Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    Buffer.alloc(0),
  ])
    assert.equal(sniffImage(bad), null);
  assert.equal(sniffImage("not a buffer"), null);
});

test("escapeHtml escapes & < > \" '", () => {
  assert.equal(
    escapeHtml(`<a href="x">&'</a>`),
    "&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;",
  );
  assert.equal(escapeHtml(undefined), "");
});

// ── session pieces in lib/auth.mjs ──────────────────────────────────────────────────────────────
test("a board token never verifies as a tester token and the other way round", () => {
  const exp = T0 + HOUR;
  const board = signSession({ exp }, SECRET);
  const tester = signSession({ scope: "tester", member: "tester-1", exp }, SECRET);
  assert.equal(verifySession(board, SECRET, T0), true);
  assert.equal(verifySession(tester, SECRET, T0), false, "a tester token is not a board session");
  assert.equal(sessionPayload(tester, SECRET, T0, "tester")?.member, "tester-1");
  assert.equal(sessionPayload(board, SECRET, T0, "tester"), null);
  assert.equal(sessionPayload(tester, SECRET, T0, "other"), null);
  assert.equal(sessionPayload(tester, "cd".repeat(32), T0, "tester"), null, "wrong secret");
  assert.equal(sessionPayload(tester, SECRET, exp + 1, "tester"), null, "expired");
  assert.equal(sessionPayload("junk", SECRET, T0, "tester"), null);
});

test("tester cookie: own name, HttpOnly, SameSite=Lax, Path=/report, 30 days, Secure on https", () => {
  assert.equal(TESTER_COOKIE_NAME, "ops_tester");
  const c = testerCookie("tok");
  assert.match(c, /^ops_tester=tok; /);
  for (const part of ["HttpOnly", "SameSite=Lax", "Path=/report", "Max-Age=2592000"])
    assert.ok(c.includes(part), part);
  assert.ok(!c.includes("Secure"));
  assert.ok(testerCookie("tok", { secure: true }).endsWith("; Secure"));
  const gone = clearTesterCookie({ secure: true });
  assert.match(gone, /^ops_tester=; /);
  assert.ok(
    gone.includes("Max-Age=0") && gone.includes("Path=/report") && gone.endsWith("; Secure"),
  );
});

// ── the store: T14 limits, T15 masking ──────────────────────────────────────────────────────────
test("T14: the named limits are 30 an hour, 200 a day, 60 uploads an hour, 500 reports and 500 MB in the inbox", () => {
  assert.equal(REPORTS_PER_HOUR, 30);
  assert.equal(REPORTS_PER_DAY, 200);
  assert.equal(UPLOADS_PER_HOUR, 60);
  assert.equal(INBOX_CAP, 500);
  assert.equal(INBOX_MAX_BYTES, 500 * 1024 * 1024);
});

test("T14: a report is stored with a receipt id; the 31st in an hour is refused", () => {
  const { store, dir } = mkStore();
  const ids = new Set();
  for (let i = 0; i < REPORTS_PER_HOUR; i++) {
    const r = store.submitReport("tester-1", good({ title: `Report ${i}` }));
    assert.equal(r.status, 201, `report ${i}`);
    assert.match(r.body.shortId, /^R-[0-9A-Z]{6}$/);
    ids.add(r.body.shortId);
  }
  assert.equal(ids.size, REPORTS_PER_HOUR, "short ids are unique in the inbox");
  const over = store.submitReport("tester-1", good());
  assert.equal(over.status, 429);
  assert.equal(over.body.message, WORDS.refuseLimit);
  assert.equal(reportFiles(dir).length, REPORTS_PER_HOUR, "the refused one stored nothing");
  // another tester has her own count
  assert.equal(store.submitReport("tester-2", good()).status, 201);
});

test("T14: the hour passes, the count restarts; the 201st in a day is refused", () => {
  const { store, clock } = mkStore();
  let sent = 0;
  for (let k = 0; k < 8; k++) {
    for (let i = 0; i < REPORTS_PER_HOUR && sent < REPORTS_PER_DAY; i++) {
      assert.equal(store.submitReport("tester-1", good()).status, 201, `report ${sent}`);
      sent += 1;
    }
    clock.t += HOUR + 60_000; // a new hour
  }
  assert.equal(sent, REPORTS_PER_DAY);
  const r = store.submitReport("tester-1", good());
  assert.equal(r.status, 429);
  assert.equal(r.body.message, WORDS.refuseLimit);
  clock.t += 24 * HOUR; // the next day
  assert.equal(store.submitReport("tester-1", good()).status, 201);
});

test("T14: an inbox already holding INBOX_CAP unacknowledged reports refuses the next", () => {
  const dir = tmp();
  mkdirSync(join(dir, "reports"), { recursive: true });
  for (let i = 0; i < INBOX_CAP; i++) {
    const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
    writeFileSync(
      join(dir, "reports", `${id}.json`),
      JSON.stringify({
        id,
        shortId: `R-${String(i).padStart(6, "0")}`,
        member: "tester-9",
        createdAt: "2026-11-01T00:00:00.000Z",
        acked: false,
      }),
    );
  }
  const { store } = mkStore({ dir });
  assert.equal(store.unackedCount(), INBOX_CAP);
  const r = store.submitReport("tester-1", good());
  assert.equal(r.status, 507);
  assert.equal(r.body.message, WORDS.inboxFull);
  assert.equal(reportFiles(dir).length, INBOX_CAP);
  // acknowledging one makes room again
  const first = readdirSync(join(dir, "reports"))
    .sort()[0]
    .replace(/\.json$/, "");
  assert.equal(store.ack([first]), 1);
  assert.equal(store.submitReport("tester-1", good()).status, 201);
});

test("T14: the 61st upload in an hour is refused, the next hour is fine", () => {
  const { store, clock } = mkStore();
  for (let i = 0; i < UPLOADS_PER_HOUR; i++) assert.equal(store.takeUploadSlot("tester-1"), true);
  assert.equal(store.takeUploadSlot("tester-1"), false);
  assert.equal(store.takeUploadSlot("tester-2"), true);
  clock.t += HOUR + 1000;
  assert.equal(store.takeUploadSlot("tester-1"), true);
  assert.equal(store.uploadLimitMessage, WORDS.refuseUploadLimit);
});

test("T15: a listed client name and an outside email are stored masked, on every text field", () => {
  const { store, dir } = mkStore({ names: () => ({ names: ["Acme Foods"], error: null }) });
  const r = store.submitReport(
    "tester-1",
    good({
      title: "Acme Foods order stuck",
      doing: "I was editing the acme foods order",
      happened: "Mail jo@outside-company.com about it",
      expected: "fine for Acme Foods",
      page: "https://acme-foods.example.com/o",
    }),
  );
  assert.equal(r.status, 201);
  const file = readdirSync(join(dir, "reports")).find((f) => f.endsWith(".json"));
  const raw = readFileSync(join(dir, "reports", file), "utf8");
  const saved = JSON.parse(raw);
  assert.ok(!/acme foods/i.test(raw), "no listed name on disk");
  assert.ok(!raw.includes("outside-company.com"), "no outside email on disk");
  assert.match(saved.title, /a live business/);
  assert.match(saved.happened, /a live business/);
  assert.equal(saved.member, "tester-1");
  assert.equal(saved.acked, false);
  assert.equal(saved.id, file.replace(/\.json$/, ""));
  for (const k of [
    "id",
    "shortId",
    "createdAt",
    "title",
    "doing",
    "happened",
    "expected",
    "page",
    "signedInAs",
    "device",
    "severity",
    "files",
    "acked",
    "member",
  ])
    assert.ok(Object.hasOwn(saved, k), k);
});

test("T15: an unreadable or empty names list refuses the report and stores nothing", () => {
  for (const names of [
    () => ({ names: [], error: "client-names.json does not parse" }),
    () => ({ names: [], error: null }),
    () => {
      throw new Error("disk");
    },
  ]) {
    const { store, dir } = mkStore({ names });
    const r = store.submitReport("tester-1", good());
    assert.equal(r.status, 503);
    assert.equal(r.body.message, WORDS.maskDown);
    assert.equal(reportFiles(dir).length, 0);
  }
});

test("a report that is missing, wrong or too long is a 400 and stores nothing", () => {
  const { store, dir } = mkStore();
  const bad = [
    good({ title: "" }),
    good({ title: "   " }),
    good({ happened: "" }),
    good({ title: "x".repeat(141) }),
    good({ doing: "x".repeat(SYMPTOM_MAX + 1) }),
    good({ happened: "x".repeat(SYMPTOM_MAX + 1) }),
    good({ expected: "x".repeat(SYMPTOM_MAX + 1) }),
    good({ page: "x".repeat(201) }),
    good({ signedInAs: "owner" }),
    good({ device: "tablet" }),
    good({ severity: "huge" }),
    good({ files: ["a", "b", "c", "d"] }),
    good({ files: "x" }),
    good({ title: 5 }),
    null,
    "text",
  ];
  for (const b of bad)
    assert.equal(store.submitReport("tester-1", b).status, 400, JSON.stringify(b)?.slice(0, 60));
  assert.equal(reportFiles(dir).length, 0);
  // the caps themselves are fine
  const edge = good({
    title: "x".repeat(140),
    doing: "x".repeat(SYMPTOM_MAX),
    page: "x".repeat(200),
    doing2: "ignored",
  });
  assert.equal(store.submitReport("tester-1", edge).status, 201);
});

test("uploads: only a real picture is stored, with an owner record; files attach once", () => {
  const { store, dir } = mkStore();
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(20, 1),
  ]);
  const up = store.saveUpload("tester-1", png);
  assert.equal(up.status, 201);
  assert.match(up.body.fileId, /^[0-9a-f]{32}$/);
  assert.deepEqual(readdirSync(join(dir, "files")).sort(), [
    `${up.body.fileId}.json`,
    `${up.body.fileId}.png`,
  ]);
  assert.deepEqual(store.readFile(up.body.fileId).member, "tester-1");
  assert.equal(store.readFile("../x"), null);
  assert.equal(store.readFile("g".repeat(32)), null);
  const bad = store.saveUpload("tester-1", Buffer.from("<html>"));
  assert.equal(bad.status, 415);
  assert.equal(bad.body.message, "That file isn't a PNG, JPG or WebP picture. Try another file.");
  assert.equal(readdirSync(join(dir, "files")).length, 2, "nothing more stored");

  // another tester's picture, or one that does not exist, cannot be attached
  assert.equal(store.submitReport("tester-2", good({ files: [up.body.fileId] })).status, 400);
  assert.equal(store.submitReport("tester-1", good({ files: ["0".repeat(32)] })).status, 400);
  assert.equal(
    store.submitReport("tester-1", good({ files: [up.body.fileId, up.body.fileId] })).status,
    400,
  );
  const ok = store.submitReport("tester-1", good({ files: [up.body.fileId] }));
  assert.equal(ok.status, 201);
  // already attached to a report: not again
  assert.equal(store.submitReport("tester-1", good({ files: [up.body.fileId] })).status, 400);
  const saved = JSON.parse(
    readFileSync(join(dir, "reports", readdirSync(join(dir, "reports"))[0]), "utf8"),
  );
  assert.deepEqual(saved.files, [{ id: up.body.fileId, type: "png" }]);
});

test("pull: unacknowledged reports in order with a cursor, ack is idempotent and atomic", () => {
  const { store, clock, dir } = mkStore();
  const made = [];
  for (let i = 0; i < 3; i++) {
    clock.t += 1000;
    made.push(store.submitReport("tester-1", good({ title: `r${i}` })).body.shortId);
  }
  const all = store.listPull(null);
  assert.deepEqual(
    all.reports.map((r) => r.title),
    ["r0", "r1", "r2"],
  );
  assert.equal(all.next, null);
  const after = store.listPull(all.reports[0].id);
  assert.deepEqual(
    after.reports.map((r) => r.title),
    ["r1", "r2"],
  );
  assert.equal(
    store.ack([all.reports[0].id, "not-an-id", "00000000-0000-4000-8000-000000000000"]),
    1,
  );
  assert.equal(store.ack([all.reports[0].id]), 1, "acking twice is harmless");
  assert.deepEqual(
    store.listPull(null).reports.map((r) => r.title),
    ["r1", "r2"],
  );
  assert.equal(
    readdirSync(join(dir, "reports")).filter((f) => !/^[0-9a-f-]{36}\.json$/.test(f)).length,
    0,
    "no temp files left",
  );
  assert.equal(store.listMine("tester-1").length, 3, "an acknowledged report is still hers");
  assert.deepEqual(store.listMine("tester-2"), []);
  assert.equal(made.length, 3);
});

// ── T18 folding ─────────────────────────────────────────────────────────────────────────────────
const RID = "11111111-2222-4333-8444-555555555555";
const snapOf = (items, extra = {}) => ({
  items,
  bugs: [],
  sources: { bugs: { ok: true } },
  ...extra,
});
const itemFor = (over) => ({
  id: "I1",
  status: "draft",
  tags: [`intake:${RID}`],
  related: [],
  ...over,
});

test("T18 fold: received, accepted, fixed, not a bug", () => {
  assert.equal(foldStatus(RID, snapOf([])).key, "received", "no item yet");
  assert.equal(foldStatus(RID, null).key, "received", "no snapshot yet");
  assert.equal(foldStatus(RID, snapOf([itemFor()])).key, "received", "a draft still open");
  assert.equal(foldStatus(RID, snapOf([{ ...itemFor(), tags: ["intake:other"] }])).key, "received");
  const promoted = itemFor({
    status: "dropped",
    tags: [`intake:${RID}`, "promoted"],
    related: ["B1500"],
  });
  const open = snapOf([promoted], { bugs: [{ id: "B1500", fix: { state: "none" } }] });
  assert.equal(foldStatus(RID, open).key, "accepted");
  const deployed = snapOf([promoted], { bugs: [{ id: "B1500", fix: { state: "deployed" } }] });
  assert.equal(foldStatus(RID, deployed).key, "fixed");
  assert.equal(
    foldStatus(RID, snapOf([promoted])).key,
    "fixed",
    "no longer in the open list of a healthy registry",
  );
  assert.equal(
    foldStatus(RID, snapOf([promoted], { sources: { bugs: { ok: false } } })).key,
    "accepted",
    "an unreadable registry never claims a fix",
  );
  assert.equal(
    foldStatus(
      RID,
      snapOf([promoted], { bugsFixedByNote: [{ id: "B1500" }], sources: { bugs: { ok: false } } }),
    ).key,
    "fixed",
  );
  const rejected = itemFor({
    status: "dropped",
    tags: [`intake:${RID}`, "rejected"],
    rejectReason: "Works as designed.",
  });
  const r = foldStatus(RID, snapOf([rejected]));
  assert.equal(r.key, "rejected");
  assert.equal(r.reason, "Works as designed.");
  assert.equal(foldStatus(RID, snapOf([{ ...rejected, rejectReason: undefined }])).reason, null);
  assert.equal(
    foldStatus(RID, snapOf([itemFor({ status: "dropped" })])).key,
    "received",
    "closed with neither tag",
  );
  const labels = ["received", "accepted", "fixed", "rejected"].map(
    (k) =>
      foldStatus(
        RID,
        k === "received"
          ? snapOf([])
          : k === "accepted"
            ? open
            : k === "fixed"
              ? deployed
              : snapOf([rejected]),
      ).label,
  );
  assert.deepEqual(labels, ["Received", "Accepted", "Fixed, please try again", "Not a bug"]);
});

// ── the words on the rendered pages (SA-C sections 1 to 5) ───────────────────────────────────────
const inOrder = (html, parts) => {
  let at = -1;
  for (const p of parts) {
    const i = html.indexOf(p, at + 1);
    assert.ok(i > at, `"${p}" is on the page after the previous label`);
    at = i;
  }
};

test("words 1: the sign-in page", () => {
  const html = decode(renderLoginPage({}));
  for (const w of ["Tester sign-in", "Name", "Password", "Sign in"]) assert.ok(html.includes(w), w);
  assert.ok(!html.includes("That name and password don't match"));
  assert.ok(
    decode(renderLoginPage({ error: 1 })).includes(
      "That name and password don't match. Try again.",
    ),
  );
  assert.ok(
    decode(renderLoginPage({ error: 2 })).includes(
      "Too many tries. Wait 15 minutes, then try again.",
    ),
  );
  assert.ok(html.includes('action="/report/login"'));
  assert.ok(html.includes('rel="stylesheet" href="/report.css"'));
  assert.ok(
    !/<script[^>]*>[^<]/.test(html) && !/\son\w+=/.test(html) && !/\sstyle=/.test(html),
    "no inline script, handler or style",
  );
});

test("words 2 to 4: the report form, in order, with every refusal line on the page", () => {
  const html = decode(renderReportPage({ member: "tester-1" }));
  inOrder(html, [
    "Report a problem",
    "Tell us what went wrong. A screenshot helps.",
    "Short title",
    "What were you doing?",
    "What happened?",
    "What did you expect to happen?",
    "Page address",
    "Signed in as",
    "On a",
    "How bad is it?",
    "Add a screenshot",
    "Send report",
  ]);
  for (const w of [
    "Paste the address from the browser bar",
    "Admin",
    "Staff",
    "Driver",
    "Buyer",
    "Computer",
    "Phone",
    "It stops me",
    "It's in my way",
    "It's small",
    "Up to 3 pictures. PNG, JPG or WebP, up to 5 MB each.",
    "That's the most one report can take. Remove one to add another.",
    'data-msg-shot-remove="Remove"',
    "Thanks. Your report is in: ",
    ". You can follow it under ",
    "My reports",
    "Sign out",
    "That file isn't a PNG, JPG or WebP picture. Try another file.",
    "That picture is over 5 MB. Try a smaller one.",
    WORDS.refuseLimit,
    WORDS.refuseUploadLimit,
    WORDS.inboxFull,
    WORDS.maskDown,
    "Your session ended. Sign in again; what you typed is kept on this page.",
  ])
    assert.ok(html.includes(w), w);
  assert.match(html, /maxlength="140"/);
  assert.match(html, /maxlength="200"/);
  assert.equal((html.match(/maxlength="1000"/g) ?? []).length, 3);
  assert.ok(html.includes('src="/report.js"'));
  assert.ok(
    !/<script[^>]*>[^<]/.test(html) && !/\son\w+=/.test(html) && !/\sstyle=/.test(html),
    "no inline script, handler or style",
  );
  assert.ok(/name="viewport"/.test(html));
});

test("words 5: My reports rows, the four statuses, the empty state, escaping", () => {
  const empty = decode(renderMinePage({ member: "tester-1", rows: [] }));
  for (const w of ["My reports", "You haven't sent any reports yet.", "Sign out"])
    assert.ok(empty.includes(w), w);
  const row = (key, label, text, reason = null) => ({
    shortId: "R-AB12CD",
    title: 'Order <b>stuck</b> & "slow"',
    createdAt: "2026-11-28T09:30:00.000Z",
    status: { key, label, text, reason },
  });
  const raw = renderMinePage({
    member: "tester-1",
    rows: [
      row("received", "Received", "We have it and will look at it."),
      row("accepted", "Accepted", "Thanks, it's a real problem and it's on our list."),
      row("fixed", "Fixed, please try again", "We think this is fixed. Please try it again."),
      row("rejected", "Not a bug", null, "It <i>works</i> as designed."),
    ],
  });
  assert.ok(!raw.includes("<b>stuck</b>") && !raw.includes("<i>works</i>"), "user text is escaped");
  const html = decode(raw);
  for (const w of [
    'R-AB12CD · Order <b>stuck</b> & "slow" · 2026-11-28',
    "Received",
    "We have it and will look at it.",
    "Accepted",
    "Thanks, it's a real problem and it's on our list.",
    "Fixed, please try again",
    "We think this is fixed. Please try it again.",
    "Not a bug",
    "It <i>works</i> as designed.",
  ])
    assert.ok(html.includes(w), w);
  assert.ok(!html.includes("You haven't sent any reports yet."));
  assert.ok(html.includes('src="/report.js"'));
});

// ── T16: the online service never writes git ────────────────────────────────────────────────────
test("T16: the intake code has no process, exec, git or write-guard hooks at all", () => {
  const FORBIDDEN =
    /\b(?:child_process|exec|execSync|execFile|spawn|spawnSync|fork|simpleGit|readOnlyExec)\b|\bgit\b/;
  const intake = readFileSync(join(HERE, "..", "lib", "intake.mjs"), "utf8");
  assert.ok(!FORBIDDEN.test(intake), `lib/intake.mjs: ${FORBIDDEN.exec(intake)?.[0]}`);
  // the new server code is fenced by markers
  const server = readFileSync(join(HERE, "..", "server.mjs"), "utf8");
  const blocks = [
    ...server.matchAll(/\/\/ tester intake \(begin\)([\s\S]*?)\/\/ tester intake \(end\)/g),
  ].map((m) => m[1]);
  assert.ok(blocks.length >= 2, "the router and main() wiring are fenced");
  for (const b of blocks)
    assert.ok(!FORBIDDEN.test(b), `server.mjs wiring: ${FORBIDDEN.exec(b)?.[0]}`);
});

// ── F1: the inbox byte cap (500 MB in the spec; a small value here) ─────────────────────────────
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const pngOf = (n) => Buffer.concat([Buffer.from(PNG_SIG), Buffer.alloc(n - PNG_SIG.length, 1)]);
const listAll = (dir) =>
  ["reports", "files"].flatMap((d) =>
    existsSync(join(dir, d)) ? readdirSync(join(dir, d)).map((f) => `${d}/${f}`) : [],
  );
const bytesOnDisk = (dir) => listAll(dir).reduce((sum, f) => sum + statSync(join(dir, f)).size, 0);
const noSpace = () => Object.assign(new Error("no space left on device"), { code: "ENOSPC" });

test("F1: an upload that would pass the byte cap is refused and files/ is unchanged", () => {
  const { store, dir } = mkStore({ maxBytes: 1500 });
  assert.equal(store.saveUpload("tester-1", pngOf(100)).status, 201);
  const before = listAll(dir).sort();
  const r = store.saveUpload("tester-1", pngOf(1400));
  assert.equal(r.status, 507);
  assert.equal(r.body.code, "inbox-full");
  assert.equal(r.body.message, WORDS.inboxFull);
  assert.deepEqual(listAll(dir).sort(), before, "nothing stored, no temp file left");
  // the room that is left still works, up to the cap
  let n = 0;
  while (store.saveUpload("tester-1", pngOf(100)).status === 201) {
    n += 1;
    assert.ok(n < 20, "the cap stops it");
  }
  assert.ok(n >= 1);
  assert.ok(bytesOnDisk(dir) <= 1500, `on disk ${bytesOnDisk(dir)} stays under the cap`);
});

test("F1: what is already on disk counts toward the cap (scanned on first use)", () => {
  const dir = tmp();
  mkdirSync(join(dir, "files"), { recursive: true });
  writeFileSync(join(dir, "files", "old.bin"), Buffer.alloc(2000));
  const { store } = mkStore({ dir, maxBytes: 2500 });
  assert.equal(store.saveUpload("tester-1", pngOf(900)).status, 507);
  assert.equal(store.saveUpload("tester-1", pngOf(100)).status, 201);
});

test("F1: a report that would pass the byte cap is refused and reports/ is unchanged", () => {
  const { store, dir } = mkStore({ maxBytes: 2500 });
  let stored = 0;
  let refused = null;
  for (let i = 0; i < 12 && !refused; i++) {
    const r = store.submitReport("tester-1", good({ title: `Report ${i}` }));
    if (r.status === 201) stored += 1;
    else refused = r;
  }
  assert.ok(stored >= 1, "some fit");
  assert.ok(refused, "one did not");
  assert.equal(refused.status, 507);
  assert.equal(refused.body.code, "inbox-full");
  assert.equal(refused.body.message, WORDS.inboxFull);
  assert.equal(reportFiles(dir).length, stored, "the refused one stored nothing");
  assert.ok(bytesOnDisk(dir) <= 2500);
});

test("F1: the running total matches the folder after an upload, a report, the attach and the ack", () => {
  const { store, dir } = mkStore({ maxBytes: 100_000 });
  const up = store.saveUpload("tester-1", pngOf(200));
  assert.equal(up.status, 201);
  assert.equal(bytesOnDisk(dir), store.usedBytes(), "after the upload");
  const ok = store.submitReport("tester-1", good({ files: [up.body.fileId] }));
  assert.equal(ok.status, 201);
  assert.equal(bytesOnDisk(dir), store.usedBytes(), "after the report and the attach rewrite");
  assert.equal(store.ack([store.listPull(null).reports[0].id]), 1);
  assert.equal(bytesOnDisk(dir), store.usedBytes(), "after the ack rewrite");
});

test("F1: a failed write is the inbox-full refusal, never an error, and leaves no temp file", () => {
  // a writer that leaves half a file behind and then fails with ENOSPC
  const failing = (file, data) => {
    writeFileSync(file, String(data).slice(0, 5));
    throw noSpace();
  };
  const a = mkStore({ writeFile: failing });
  const r = a.store.submitReport("tester-1", good());
  assert.equal(r.status, 507);
  assert.equal(r.body.code, "inbox-full");
  assert.equal(r.body.message, WORDS.inboxFull);
  assert.deepEqual(listAll(a.dir), [], "no report and no temp file");
  const u = a.store.saveUpload("tester-1", pngOf(50));
  assert.equal(u.status, 507);
  assert.equal(u.body.message, WORDS.inboxFull);
  assert.deepEqual(listAll(a.dir), []);

  // the picture lands but its owner record does not: the picture is taken back out
  let calls = 0;
  const second = (file, data) => {
    calls += 1;
    if (calls === 2) return failing(file, data);
    return writeFileSync(file, data);
  };
  const b = mkStore({ writeFile: second });
  const u2 = b.store.saveUpload("tester-1", pngOf(50));
  assert.equal(u2.status, 507);
  assert.deepEqual(listAll(b.dir), [], "the half-stored picture is removed");
  assert.equal(b.store.usedBytes(), 0);
});

// ── F3: acknowledged reports and their pictures never fill the inbox for good ──────────────────
// Sends a report with one picture until the byte cap refuses; returns the refusal.
function fillToCap(store, clock, member = "tester-1") {
  for (let i = 0; i < 50; i++) {
    clock.t += 1000; // each report has its own time, so "oldest" is well defined
    const up = store.saveUpload(member, pngOf(500));
    if (up.status !== 201) return up;
    const r = store.submitReport(member, good({ title: `Report ${i}`, files: [up.body.fileId] }));
    if (r.status !== 201) return r;
  }
  throw new Error("the cap never refused");
}
const ackAll = (store) => {
  const ids = store.listPull(null).reports.map((r) => r.id);
  assert.equal(store.ack(ids), ids.length);
  return ids;
};

test("F3: a full inbox takes new reports and pictures again once its reports are acknowledged", () => {
  const { store, clock, dir } = mkStore({ maxBytes: 6000 });
  assert.equal(fillToCap(store, clock).status, 507, "the inbox is full");
  const ids = ackAll(store);
  const before = listAll(dir).length;
  clock.t += 1000;
  const up = store.saveUpload("tester-1", pngOf(500));
  assert.equal(up.status, 201, "a picture is taken again");
  const r = store.submitReport("tester-1", good({ title: "After", files: [up.body.fileId] }));
  assert.equal(r.status, 201, "a report is taken again");
  assert.ok(bytesOnDisk(dir) <= 6000, "the cap still holds");
  assert.equal(bytesOnDisk(dir), store.usedBytes(), "the running total matches the folder");
  assert.ok(listAll(dir).length <= before, "room was made by removing, not by growing");
  // the oldest acknowledged report went first, with both files of its picture
  assert.equal(existsSync(join(dir, "reports", `${ids[0]}.json`)), false, "oldest report removed");
  assert.equal(
    store.listMine("tester-1").some((x) => x.id === ids[0]),
    false,
  );
  assert.equal(
    store.listMine("tester-1").some((x) => x.shortId === r.body.shortId),
    true,
  );
});

test("F3: only acknowledged reports are ever removed to make room", () => {
  const { store, clock, dir } = mkStore({ maxBytes: 6000 });
  assert.equal(fillToCap(store, clock).status, 507);
  const stored = reportFiles(dir).length;
  assert.equal(store.saveUpload("tester-1", pngOf(500)).status, 507, "still full, nothing acked");
  assert.equal(store.submitReport("tester-1", good()).status, 507);
  assert.equal(reportFiles(dir).length, stored, "no unacknowledged report was removed");
  assert.equal(store.unackedCount(), stored);
});

test("F3: an acknowledged report and its pictures are removed after the retention window", () => {
  const { store, clock, dir } = mkStore({ maxBytes: 1_000_000 });
  const up = store.saveUpload("tester-1", pngOf(500));
  store.submitReport("tester-1", good({ title: "Old", files: [up.body.fileId] }));
  const [oldId] = ackAll(store);
  const day = 24 * HOUR;
  clock.t += (ACKED_RETENTION_DAYS - 1) * day;
  assert.equal(store.submitReport("tester-1", good({ title: "Soon" })).status, 201);
  assert.equal(store.listMine("tester-1").length, 2, "still kept inside the window");
  assert.equal(listAll(dir).filter((f) => f.startsWith("files/")).length, 2, "picture still there");
  clock.t += 2 * day;
  assert.equal(store.submitReport("tester-1", good({ title: "Later" })).status, 201);
  assert.equal(
    store.listMine("tester-1").some((x) => x.id === oldId),
    false,
    "expired",
  );
  assert.deepEqual(
    listAll(dir).filter((f) => f.startsWith("files/")),
    [],
    "both files of the picture are gone",
  );
  assert.equal(store.listMine("tester-1").length, 2, "the unacknowledged ones stay");
  assert.equal(bytesOnDisk(dir), store.usedBytes());
});

test("F3: an acknowledged report written before the ack time was recorded expires by its age", () => {
  const dir = tmp();
  mkdirSync(join(dir, "reports"), { recursive: true });
  const id = "00000000-0000-4000-8000-000000000001";
  writeFileSync(
    join(dir, "reports", `${id}.json`),
    JSON.stringify({
      id,
      shortId: "R-000001",
      member: "tester-9",
      createdAt: "2026-09-01T00:00:00.000Z",
      acked: true,
    }),
  );
  const { store } = mkStore({ dir });
  assert.equal(store.submitReport("tester-1", good()).status, 201);
  assert.equal(existsSync(join(dir, "reports", `${id}.json`)), false);
});

test("F3: a request that still does not fit after pruning removes nothing", () => {
  const { store, clock, dir } = mkStore({ maxBytes: 6000 });
  assert.equal(fillToCap(store, clock).status, 507);
  const [first] = store.listPull(null).reports.map((r) => r.id);
  assert.equal(store.ack([first]), 1);
  const before = listAll(dir).sort();
  const used = store.usedBytes();
  clock.t += 1000;
  assert.equal(
    store.saveUpload("tester-1", pngOf(3000)).status,
    507,
    "too big even with the acknowledged report gone",
  );
  assert.deepEqual(listAll(dir).sort(), before, "nothing was removed for a refused request");
  assert.equal(store.usedBytes(), used);
  assert.ok(existsSync(join(dir, "reports", `${first}.json`)), "the acknowledged report stays");
});

test("F3: a report refused by the rate limit removes nothing, even an expired acknowledged one", () => {
  const { store, clock, dir } = mkStore();
  const day = 24 * HOUR;
  const up = store.saveUpload("tester-1", pngOf(500));
  store.submitReport("tester-1", good({ title: "Old", files: [up.body.fileId] }));
  const [oldId] = ackAll(store);
  const ackedAt = clock.t;
  // tester-2 uses up the hour just before the acknowledged report expires...
  clock.t = ackedAt + ACKED_RETENTION_DAYS * day - 10 * 60_000;
  for (let i = 0; i < REPORTS_PER_HOUR; i++)
    assert.equal(store.submitReport("tester-2", good({ title: `Burst ${i}` })).status, 201);
  // ...and is refused just after it expired: the refusal must not prune it.
  clock.t = ackedAt + ACKED_RETENTION_DAYS * day + 60_000;
  const before = listAll(dir).sort();
  assert.equal(store.submitReport("tester-2", good({ title: "One more" })).status, 429);
  assert.deepEqual(listAll(dir).sort(), before, "nothing was removed for a refused request");
  assert.ok(existsSync(join(dir, "reports", `${oldId}.json`)));
  // an accepted request still prunes it
  assert.equal(store.submitReport("tester-1", good({ title: "Accepted" })).status, 201);
  assert.equal(existsSync(join(dir, "reports", `${oldId}.json`)), false);
});

test("F3: a picture an unacknowledged report still uses is never removed with an acknowledged one", () => {
  const dir = tmp();
  mkdirSync(join(dir, "reports"), { recursive: true });
  mkdirSync(join(dir, "files"), { recursive: true });
  const fid = "ab".repeat(16);
  writeFileSync(join(dir, "files", `${fid}.png`), pngOf(500));
  writeFileSync(
    join(dir, "files", `${fid}.json`),
    JSON.stringify({
      member: "tester-9",
      type: "png",
      createdAt: "2026-09-01T00:00:00.000Z",
      attachedTo: null,
    }),
  );
  const ackedId = "00000000-0000-4000-8000-000000000001";
  const openId = "00000000-0000-4000-8000-000000000002";
  const files = [{ id: fid, type: "png" }];
  const seed = (id, shortId, extra) =>
    writeFileSync(
      join(dir, "reports", `${id}.json`),
      JSON.stringify({
        id,
        shortId,
        member: "tester-9",
        createdAt: "2026-09-01T00:00:00.000Z",
        files,
        ...extra,
      }),
    );
  seed(ackedId, "R-000001", { acked: true });
  seed(openId, "R-000002", { acked: false });
  const { store } = mkStore({ dir });
  assert.equal(store.submitReport("tester-1", good()).status, 201);
  assert.equal(existsSync(join(dir, "reports", `${ackedId}.json`)), false, "the expired one went");
  assert.ok(existsSync(join(dir, "reports", `${openId}.json`)));
  assert.ok(existsSync(join(dir, "files", `${fid}.png`)), "its shared picture stays");
  assert.ok(existsSync(join(dir, "files", `${fid}.json`)));
  assert.equal(bytesOnDisk(dir), store.usedBytes());
});

test("F3: the retention window is exact: 30 days less 1 ms is kept, 30 days is expired", () => {
  const { store, clock, dir } = mkStore();
  const day = 24 * HOUR;
  store.submitReport("tester-1", good({ title: "Old" }));
  const [oldId] = ackAll(store);
  const ackedAt = clock.t;
  clock.t = ackedAt + ACKED_RETENTION_DAYS * day - 1;
  assert.equal(store.submitReport("tester-1", good({ title: "Kept" })).status, 201);
  assert.ok(existsSync(join(dir, "reports", `${oldId}.json`)), "30 days less 1 ms: kept");
  clock.t = ackedAt + ACKED_RETENTION_DAYS * day;
  assert.equal(store.submitReport("tester-1", good({ title: "Expired" })).status, 201);
  assert.equal(existsSync(join(dir, "reports", `${oldId}.json`)), false, "30 days: expired");
});

// ── F2: masking can lengthen text; every stored field is cut back to its cap ────────────────────
const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const savedOf = (dir) =>
  JSON.parse(readFileSync(join(dir, "reports", readdirSync(join(dir, "reports"))[0]), "utf8"));

test("F2: a title and a page made of a listed name repeated are stored within their caps", () => {
  const { store, dir } = mkStore({ names: () => ({ names: ["Acme"], error: null }) });
  const title = "Acme,".repeat(28); // exactly 140
  const page = "Acme,".repeat(40); // exactly 200
  const doing = "Acme,".repeat(200); // exactly 1000
  assert.equal(title.length, 140);
  assert.equal(page.length, 200);
  assert.equal(doing.length, 1000);
  const r = store.submitReport(
    "tester-1",
    good({ title, page, doing, happened: doing, expected: doing }),
  );
  assert.equal(r.status, 201);
  const saved = savedOf(dir);
  assert.ok(saved.title.length <= 140 && saved.title.length > 100, `title ${saved.title.length}`);
  assert.ok(saved.page.length <= 200 && saved.page.length > 150, `page ${saved.page.length}`);
  for (const k of ["doing", "happened", "expected"])
    assert.ok(saved[k].length <= SYMPTOM_MAX, `${k} ${saved[k].length}`);
  assert.ok(!/acme/i.test(JSON.stringify(saved)), "still masked after the cut");
});

test("F2: a 192-character page address with outside emails is stored at 200 or fewer", () => {
  const { store, dir } = mkStore();
  const page = `${"a@b.co,".repeat(27)}xyz`; // 27 x 7 + 3 = 192
  assert.equal(page.length, 192);
  assert.equal(store.submitReport("tester-1", good({ page })).status, 201);
  const saved = savedOf(dir);
  assert.ok(saved.page.length <= 200, `page ${saved.page.length}`);
  assert.ok(!saved.page.includes("a@b.co"), "the emails are still masked");
});

test("F2: the cut never splits a surrogate pair", () => {
  const { store, dir } = mkStore({ names: () => ({ names: ["Acme"], error: null }) });
  // 4 + 68 x 2 = 140 units; masked, the name grows by 11, so the cut lands inside an emoji
  const title = `Acme${"\u{1F600}".repeat(68)}`;
  assert.equal(title.length, 140);
  assert.equal(store.submitReport("tester-1", good({ title })).status, 201);
  const saved = savedOf(dir);
  assert.ok(saved.title.length <= 140);
  assert.ok(!lone.test(saved.title), "no lone surrogate");
  assert.ok(saved.title.startsWith("a live business"));
});

// ── L2: token-like strings are redacted on receipt ──────────────────────────────────────────────
test("L2: a token-like string and an Authorization header are stored redacted", () => {
  const { store, dir } = mkStore();
  const token = `ghp_${"aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF3hJ6"}`;
  assert.equal(token.length, 40);
  const r = store.submitReport(
    "tester-1",
    good({
      happened: `It printed ${token} on screen`,
      doing: "Header was Authorization: Bearer abcdef123456",
    }),
  );
  assert.equal(r.status, 201);
  const raw = readFileSync(join(dir, "reports", readdirSync(join(dir, "reports"))[0]), "utf8");
  assert.ok(!raw.includes(token) && !raw.includes("abcdef123456"), "the secrets are not on disk");
  assert.match(savedOf(dir).happened, /\[redacted\]/);
  assert.match(savedOf(dir).doing, /\[redacted\]/);
});

// ── item 7: a stale names list (a list WITH an error) fails closed ──────────────────────────────
test("a names list that carries an error, even a non-empty one, refuses the report", () => {
  const { store, dir } = mkStore({
    names: () => ({ names: ["acme"], error: "client-names.json does not parse" }),
  });
  const r = store.submitReport("tester-1", good({ title: "Acme order" }));
  assert.equal(r.status, 503);
  assert.equal(r.body.message, WORDS.maskDown);
  assert.equal(r.body.code, "save-failed");
  assert.deepEqual(listAll(dir), []);
});

// ── L4: the dummy sign-in hash is built when the intake is created ──────────────────────────────
test("L4: no lazily built dummy hash is left in the sign-in path", () => {
  const src = readFileSync(join(HERE, "..", "lib", "intake.mjs"), "utf8");
  assert.ok(!/dummyHash\s*\?\?=/.test(src), "no first-sign-in initialisation");
  assert.ok(!/^let dummyHash/m.test(src), "no module-level slot filled on demand");
});
