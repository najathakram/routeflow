// The tester report form (W-1508 PR-G). A tester signs in with her own name and password, sends a
// report (and up to three pictures) from /report, and follows it under /report/mine. Reports land
// as one JSON file each in an inbox folder on the service's own mounted volume (RF_INTAKE_DIR);
// the PC monitor pulls them over a bearer-token endpoint (PR-H). This module never touches the
// board's data store and never starts a process: it reads and writes files under the inbox, and
// that is all. Every visible string is in WORDS (the SA-C words, verbatim).
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  SESSION_MAX_AGE_S,
  TESTER_COOKIE_NAME,
  clearTesterCookie,
  createFailureLimiter,
  createRateLimiter,
  hashPassword,
  isWellFormedHash,
  parseCookies,
  sessionPayload,
  signSession,
  testerCookie,
  verifyPassword,
} from "./auth.mjs";
import { isStrongSecret, redact } from "./cloud.mjs";
import { fallbackMaskText, maskText } from "./mask.mjs";
import { BUG_ID_RE } from "./schema.mjs";
import { SYMPTOM_MAX } from "./triage.mjs";

// ── the named limits ────────────────────────────────────────────────────────────────────────────
export const REPORTS_PER_HOUR = 30; // per tester
export const REPORTS_PER_DAY = 200; // per tester
export const UPLOADS_PER_HOUR = 60; // per tester
export const INBOX_CAP = 500; // unacknowledged reports in the inbox
export const INBOX_MAX_BYTES = 500 * 1024 * 1024; // everything under the inbox folder
// An acknowledged report (and its pictures) stays this long: the lead's draft links to the first
// picture on this service, so it must outlive the triage. Not the evidence host's 90-day ruling.
export const ACKED_RETENTION_DAYS = 30;
export const REPORT_BODY_MAX = 32 * 1024;
export const UPLOAD_MAX_BYTES = 5 * 1024 * 1024;
export const LOGIN_BODY_MAX = 4 * 1024;
export const PULL_PAGE = 100;
export const TITLE_MAX = 140;
export const PAGE_MAX = 200; // the item schema's `screen` cap
export const MAX_FILES = 3;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

// ── the words (SA-C, W-1508): the only user-facing sentences in this feature ────────────────────
export const WORDS = {
  loginTitle: "Tester sign-in",
  name: "Name",
  password: "Password",
  signIn: "Sign in",
  loginWrong: "That name and password don't match. Try again.",
  loginBlocked: "Too many tries. Wait 15 minutes, then try again.",
  formTitle: "Report a problem",
  formLede: "Tell us what went wrong. A screenshot helps.",
  fTitle: "Short title",
  fDoing: "What were you doing?",
  fHappened: "What happened?",
  fExpected: "What did you expect to happen?",
  fPage: "Page address",
  pagePlaceholder: "Paste the address from the browser bar",
  fSignedIn: "Signed in as",
  fDevice: "On a",
  fSeverity: "How bad is it?",
  signedInOptions: [
    ["admin", "Admin"],
    ["staff", "Staff"],
    ["driver", "Driver"],
    ["buyer", "Buyer"],
  ],
  deviceOptions: [
    ["computer", "Computer"],
    ["phone", "Phone"],
  ],
  severityOptions: [
    ["stops", "It stops me"],
    ["in-the-way", "It's in my way"],
    ["small", "It's small"],
  ],
  addShot: "Add a screenshot",
  // SA-C 7254304801: the limit is stated once, in the help line; at 3 the button is off and the help says why
  shotHelp: "Up to 3 pictures. PNG, JPG or WebP, up to 5 MB each.",
  shotFull: "That's the most one report can take. Remove one to add another.",
  shotRemove: "Remove", // each picture's button; its accessible name is "Remove {file name}"
  send: "Send report",
  receiptA: "Thanks. Your report is in: ",
  receiptB: ". You can follow it under ",
  receiptC: ".",
  myReports: "My reports",
  wrongKind: "That file isn't a PNG, JPG or WebP picture. Try another file.",
  tooBig: "That picture is over 5 MB. Try a smaller one.",
  reportLimit: "You've sent a lot of reports for now. Try again in an hour.",
  uploadLimit: "You've added a lot of pictures for now. Try again in an hour.",
  inboxFull: "We can't take new reports right now. Try again later.",
  saveFailed: "We couldn't save your report. Try again in a few minutes.",
  signedOut: "Your session ended. Sign in again; what you typed is kept on this page.",
  empty: "You haven't sent any reports yet.",
  signOut: "Sign out",
};
const STATUS_WORDS = {
  received: { label: "Received", text: "We have it and will look at it." },
  accepted: { label: "Accepted", text: "Thanks, it's a real problem and it's on our list." },
  fixed: { label: "Fixed, please try again", text: "We think this is fixed. Please try it again." },
  rejected: { label: "Not a bug", text: null }, // the lead's reason is the text
};

// ── scope: which door a path belongs to ─────────────────────────────────────────────────────────
const TESTER_PATHS = new Set([
  "/report",
  "/report/upload",
  "/report/mine",
  "/report/login",
  "/report/logout",
  "/report.css",
  "/report.js",
]);
const PULL_PATHS = new Set(["/api/intake", "/api/intake/ack"]);
const FILE_PATH_RE = /^\/report\/file\/([^/]*)$/;

/**
 * "tester" for the form's paths, "pull" for the two pull endpoints, "board" for everything else.
 * The form's own prefix never falls through to the board: a name under it that the form does not
 * serve is "tester" too, and the form's handler answers it with the plain 404.
 */
export function routeScope(path) {
  if (PULL_PATHS.has(path)) return "pull";
  if (TESTER_PATHS.has(path) || FILE_PATH_RE.test(path)) return "tester";
  if (path === "/report" || path.startsWith("/report/") || path.startsWith("/report."))
    return "tester";
  return "board";
}

// ── config ──────────────────────────────────────────────────────────────────────────────────────
/**
 * OPS_TESTERS_JSON: a JSON array of { member, passwordHash }. Returns { testers, error }. No value
 * (or an empty list) = no testers, no error; anything malformed = no testers and an error line
 * that never carries the value. A bad entry turns the whole form off.
 */
export function parseTesters(raw) {
  const off = (error) => ({ testers: [], error });
  if (raw === undefined || raw === null || String(raw).trim() === "")
    return { testers: [], error: null };
  let parsed;
  try {
    parsed = JSON.parse(String(raw));
  } catch {
    return off("OPS_TESTERS_JSON does not parse");
  }
  if (!Array.isArray(parsed)) return off("OPS_TESTERS_JSON is not a list");
  const seen = new Set();
  const testers = [];
  for (const e of parsed) {
    const member = typeof e?.member === "string" ? e.member.trim() : "";
    const hash = typeof e?.passwordHash === "string" ? e.passwordHash.trim() : "";
    if (!member || member.length > 80 || !isWellFormedHash(hash))
      return off("OPS_TESTERS_JSON has an entry without a member and a well-formed password hash");
    if (seen.has(member.toLowerCase())) return off("OPS_TESTERS_JSON names a member twice");
    seen.add(member.toLowerCase());
    testers.push({ member, passwordHash: hash });
  }
  return { testers, error: null };
}

// ── small pure helpers ──────────────────────────────────────────────────────────────────────────
export function escapeHtml(v) {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const IMAGE_TYPES = {
  png: { ext: "png", contentType: "image/png" },
  jpg: { ext: "jpg", contentType: "image/jpeg" },
  webp: { ext: "webp", contentType: "image/webp" },
};

/** "png" | "jpg" | "webp" by the first bytes only, else null. Never by name or header. */
export function sniffImage(buf) {
  if (!Buffer.isBuffer(buf)) return null;
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  )
    return "png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
  if (
    buf.length >= 12 &&
    buf.toString("latin1", 0, 4) === "RIFF" &&
    buf.toString("latin1", 8, 12) === "WEBP"
  )
    return "webp";
  return null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FILE_ID_RE = /^[0-9a-f]{32}$/;
const REPORT_FILE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/;
const SIGNED_IN = new Set(WORDS.signedInOptions.map(([v]) => v));
const DEVICES = new Set(WORDS.deviceOptions.map(([v]) => v));
const SEVERITIES = new Set(WORDS.severityOptions.map(([v]) => v));

/** A write into the inbox failed (no space, no permission, ...): the caller says inbox-full. */
class InboxWriteError extends Error {}

/** Cuts `s` to `max` UTF-16 units without ever splitting a surrogate pair. */
function fit(s, max) {
  if (s.length <= max) return s;
  let end = max;
  const c = s.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end -= 1; // the first half of a pair: leave the pair out
  return s.slice(0, end);
}
const sizeOf = (data) => (Buffer.isBuffer(data) ? data.length : Buffer.byteLength(String(data)));

const byCreated = (a, b) =>
  String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")) ||
  String(a.id ?? "").localeCompare(String(b.id ?? ""));

// ── My reports: the status, folded from the snapshot the server already holds ──────────────────
function bugIsFixed(bugId, snapshot) {
  const open = (Array.isArray(snapshot?.bugs) ? snapshot.bugs : []).find((b) => b?.id === bugId);
  if (open) return open.fix?.state === "deployed";
  if (
    Array.isArray(snapshot?.bugsFixedByNote) &&
    snapshot.bugsFixedByNote.some((b) => b?.id === bugId)
  )
    return true;
  // Not in the open list of a registry that was read: closed. An unreadable registry claims nothing.
  return snapshot?.sources?.bugs?.ok === true;
}

/**
 * The tester-facing status of one report: { key, label, text, reason }. The triage draft that
 * carries the tag `intake:<report id>` decides: no draft, or a draft still open = received; closed
 * as promoted with a bug id = accepted (fixed once that bug is fixed); closed as rejected = not a
 * bug (the reason is `rejectReason` on the item when the snapshot carries one).
 */
export function foldStatus(reportId, snapshot) {
  const make = (key, reason = null) => ({
    key,
    label: STATUS_WORDS[key].label,
    text: key === "rejected" ? reason : STATUS_WORDS[key].text,
    reason,
  });
  const tag = `intake:${reportId}`;
  const items = Array.isArray(snapshot?.items) ? snapshot.items : [];
  const it = items.find((x) => Array.isArray(x?.tags) && x.tags.includes(tag));
  if (!it || it.status !== "dropped") return make("received");
  if (it.tags.includes("rejected")) {
    const reason =
      typeof it.rejectReason === "string" && it.rejectReason.trim() ? it.rejectReason.trim() : null;
    return make("rejected", reason);
  }
  if (it.tags.includes("promoted")) {
    const bug = (Array.isArray(it.related) ? it.related : []).find((x) =>
      BUG_ID_RE.test(String(x)),
    );
    if (bug) return make(bugIsFixed(bug, snapshot) ? "fixed" : "accepted");
  }
  return make("received");
}

// ── the inbox store (files under one folder; no other IO) ───────────────────────────────────────
const refuse = (status, code, message) => ({ status, body: { code, message } });

/**
 * @param {{ dir: string, now?: () => number,
 *           names: () => { names: string[], error: string|null } }} deps
 */
export function createIntakeStore({
  dir,
  now = Date.now,
  names,
  maxBytes = INBOX_MAX_BYTES,
  writeFile = writeFileSync,
}) {
  const reportsDir = join(dir, "reports");
  const filesDir = join(dir, "files");
  const hourly = createRateLimiter({ max: REPORTS_PER_HOUR, windowMs: HOUR_MS });
  const daily = createRateLimiter({ max: REPORTS_PER_DAY, windowMs: DAY_MS });
  const uploads = createRateLimiter({ max: UPLOADS_PER_HOUR, windowMs: HOUR_MS });

  // The inbox folder is read once, on first use; this process is its only writer (one replica), so
  // every write below also updates the map and no request rescans the folder.
  let cache = null; // report file id -> report
  const loaded = () => {
    if (cache) return cache;
    cache = new Map();
    let files;
    try {
      files = readdirSync(reportsDir);
    } catch {
      return cache;
    }
    for (const f of files) {
      if (!REPORT_FILE_RE.test(f)) continue;
      try {
        const r = JSON.parse(readFileSync(join(reportsDir, f), "utf8"));
        if (r && typeof r === "object") cache.set(f.slice(0, -5), r);
      } catch {
        /* an unreadable file is skipped, never fatal */
      }
    }
    return cache;
  };
  const readOne = (id) => loaded().get(id) ?? null;
  const readReports = () => [...loaded().values()];
  // Bytes under the inbox folder: scanned once on first use, then kept by put() and drop().
  let used = null;
  const usage = () => {
    if (used !== null) return used;
    used = 0;
    for (const d of [reportsDir, filesDir]) {
      let list;
      try {
        list = readdirSync(d);
      } catch {
        continue;
      }
      for (const f of list) {
        try {
          used += statSync(join(d, f)).size;
        } catch {
          /* gone meanwhile */
        }
      }
    }
    return used;
  };
  // The only writer: a temp file, then a rename. Any failure removes the temp file and is an
  // InboxWriteError; the running total only moves when the new file is in place.
  const put = (file, data) => {
    usage();
    const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
    let old = 0;
    try {
      old = statSync(file).size;
    } catch {
      /* a new file */
    }
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFile(tmp, data);
      renameSync(tmp, file);
    } catch (err) {
      try {
        unlinkSync(tmp);
      } catch {
        /* never created, or already gone */
      }
      throw new InboxWriteError(err?.code ?? "write failed");
    }
    used += sizeOf(data) - old;
  };
  const drop = (file, size) => {
    try {
      unlinkSync(file);
      used -= size;
    } catch {
      /* already gone */
    }
  };
  const saveReport = (id, report) => {
    put(join(reportsDir, `${id}.json`), JSON.stringify(report));
    loaded().set(id, report);
  };
  const dropFile = (file) => {
    try {
      drop(file, statSync(file).size);
    } catch {
      /* already gone */
    }
  };
  // When an acknowledged report was taken (reports acknowledged before `ackedAt` existed: created).
  const ackedAt = (r) => Date.parse(r.ackedAt ?? r.createdAt) || 0;
  // A report's picture files: [file id, [picture path, owner-record path]] for each valid entry.
  const pictureFiles = (r) =>
    (Array.isArray(r.files) ? r.files : []).flatMap((f) => {
      const type = IMAGE_TYPES[f?.type];
      if (!type || typeof f.id !== "string" || !FILE_ID_RE.test(f.id)) return [];
      return [[f.id, [join(filesDir, `${f.id}.${type.ext}`), join(filesDir, `${f.id}.json`)]]];
    });
  const sizeOnDisk = (file) => {
    try {
      return statSync(file).size;
    } catch {
      return 0;
    }
  };
  // Frees room for `need` more bytes: first whatever outlived the retention window (an ack time
  // ACKED_RETENTION_DAYS or more ago), then the oldest acknowledged reports, never an unacknowledged
  // one. The plan is costed first: when even all of it would not make `need` fit, nothing is
  // removed. A picture goes only with the last report that lists it. False = it does not fit.
  const makeRoom = (need) => {
    const all = [...loaded()];
    const refs = new Map(); // picture file id -> reports listing it
    for (const [, r] of all)
      for (const [fid] of pictureFiles(r)) refs.set(fid, (refs.get(fid) ?? 0) + 1);
    const acked = all.filter(([, r]) => r.acked).sort((a, b) => ackedAt(a[1]) - ackedAt(b[1]));
    const cutoff = now() - ACKED_RETENTION_DAYS * DAY_MS;
    const base = usage();
    const plan = [];
    let freed = 0;
    for (const [id, r] of acked) {
      if (!(ackedAt(r) <= cutoff || base - freed + need > maxBytes)) continue;
      const pictures = [];
      for (const [fid, paths] of pictureFiles(r)) {
        const left = refs.get(fid) - 1;
        refs.set(fid, left);
        if (left === 0) {
          pictures.push(...paths);
          freed += paths.reduce((n, p) => n + sizeOnDisk(p), 0);
        }
      }
      freed += sizeOnDisk(join(reportsDir, `${id}.json`));
      plan.push({ id, pictures });
    }
    if (base - freed + need > maxBytes) return false;
    // The report goes last, so a crash in between leaves it to be removed on the next pass.
    for (const { id, pictures } of plan) {
      for (const p of pictures) dropFile(p);
      dropFile(join(reportsDir, `${id}.json`));
      loaded().delete(id);
    }
    return usage() + need <= maxBytes;
  };
  const full = () => refuse(507, "inbox-full", WORDS.inboxFull);
  const readOwner = (fileId) => {
    try {
      const o = JSON.parse(readFileSync(join(filesDir, `${fileId}.json`), "utf8"));
      return o && typeof o === "object" && Object.hasOwn(IMAGE_TYPES, o.type) ? o : null;
    } catch {
      return null;
    }
  };

  // Text fields trimmed and capped; optional ones default to "". null = the report is refused.
  function validate(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) return null;
    const text = (v, max, required) => {
      if (v === undefined || v === null) return required ? null : "";
      if (typeof v !== "string" || v.length > max) return null;
      const t = v.trim();
      return required && !t ? null : t;
    };
    const title = text(input.title, TITLE_MAX, true);
    const happened = text(input.happened, SYMPTOM_MAX, true);
    const doing = text(input.doing, SYMPTOM_MAX, false);
    const expected = text(input.expected, SYMPTOM_MAX, false);
    const page = text(input.page, PAGE_MAX, false);
    if (title === null || happened === null || doing === null || expected === null || page === null)
      return null;
    if (
      !SIGNED_IN.has(input.signedInAs) ||
      !DEVICES.has(input.device) ||
      !SEVERITIES.has(input.severity)
    )
      return null;
    const files = input.files === undefined ? [] : input.files;
    if (!Array.isArray(files) || files.length > MAX_FILES) return null;
    if (!files.every((f) => typeof f === "string" && FILE_ID_RE.test(f))) return null;
    if (new Set(files).size !== files.length) return null;
    return {
      title,
      doing,
      happened,
      expected,
      page,
      signedInAs: input.signedInAs,
      device: input.device,
      severity: input.severity,
      files,
    };
  }

  function shortIdFor(id, taken) {
    const hex = id.replace(/-/g, "").toUpperCase();
    for (let i = 0; i + 6 <= hex.length; i += 6) {
      const cand = `R-${hex.slice(i, i + 6)}`;
      if (!taken.has(cand)) return cand;
    }
    for (;;) {
      const cand = `R-${randomBytes(3).toString("hex").toUpperCase()}`;
      if (!taken.has(cand)) return cand;
    }
  }

  return {
    uploadLimitMessage: WORDS.uploadLimit,

    unackedCount: () => readReports().filter((r) => !r.acked).length,

    /** Bytes under the inbox folder (the figure the cap is checked against). */
    usedBytes: () => usage(),

    /** Counts one upload attempt for `member`; false = over the hourly limit. */
    takeUploadSlot: (member) => uploads.hit(member, now()),

    /** Stores one picture if its first bytes say PNG, JPEG or WebP. */
    saveUpload(member, buf) {
      const kind = sniffImage(buf);
      if (!kind) return refuse(415, "wrong-kind", WORDS.wrongKind);
      const fileId = randomBytes(16).toString("hex");
      const type = IMAGE_TYPES[kind];
      const target = join(filesDir, `${fileId}.${type.ext}`);
      const ownerFile = join(filesDir, `${fileId}.json`);
      const owner = JSON.stringify({
        member,
        type: kind,
        createdAt: new Date(now()).toISOString(),
        attachedTo: null,
      });
      if (!makeRoom(buf.length + sizeOf(owner))) return full();
      try {
        put(target, buf);
      } catch {
        return full();
      }
      try {
        put(ownerFile, owner);
      } catch {
        drop(target, buf.length); // a picture without its owner record is never kept
        return full();
      }
      return { status: 201, body: { fileId } };
    },

    /** { member, type, contentType, buf } for a stored picture, else null. The id is checked first. */
    readFile(fileId) {
      if (typeof fileId !== "string" || !FILE_ID_RE.test(fileId)) return null;
      const owner = readOwner(fileId);
      if (!owner) return null;
      const type = IMAGE_TYPES[owner.type];
      try {
        return {
          member: owner.member,
          type: owner.type,
          contentType: type.contentType,
          buf: readFileSync(join(filesDir, `${fileId}.${type.ext}`)),
        };
      } catch {
        return null;
      }
    },

    /** Validates, masks, applies the limits and stores one report. Returns { status, body }. */
    submitReport(member, input) {
      const v = validate(input);
      if (!v) return refuse(400, "save-failed", WORDS.saveFailed);
      // A names list that cannot be read refuses the report: nothing is stored unmasked.
      let list;
      try {
        const got = names();
        list = got && !got.error && Array.isArray(got.names) && got.names.length ? got.names : null;
      } catch {
        list = null;
      }
      if (!list) return refuse(503, "save-failed", WORDS.saveFailed);
      const t = now();
      const existing = readReports();
      if (existing.filter((r) => !r.acked).length >= INBOX_CAP) return full();
      // Each picture must be hers and not yet on a report.
      const attach = [];
      for (const fileId of v.files) {
        const owner = readOwner(fileId);
        if (!owner || owner.member !== member || owner.attachedTo)
          return refuse(400, "save-failed", WORDS.saveFailed);
        attach.push({ id: fileId, type: owner.type, owner });
      }
      // Masking can make text longer (a name becomes "a live business"): cut back to the cap after.
      const mask = (s, max) => fit(redact(fallbackMaskText(maskText(s, list))), max);
      const id = randomUUID();
      const report = {
        id,
        shortId: shortIdFor(id, new Set(existing.map((r) => r.shortId))),
        member,
        createdAt: new Date(t).toISOString(),
        title: mask(v.title, TITLE_MAX),
        doing: mask(v.doing, SYMPTOM_MAX),
        happened: mask(v.happened, SYMPTOM_MAX),
        expected: mask(v.expected, SYMPTOM_MAX),
        page: mask(v.page, PAGE_MAX),
        signedInAs: v.signedInAs,
        device: v.device,
        severity: v.severity,
        files: attach.map((a) => ({ id: a.id, type: a.type })),
        acked: false,
      };
      // The byte cap covers the report and the attach rewrites of its pictures.
      const rewrites = attach.map((a) => ({
        file: join(filesDir, `${a.id}.json`),
        data: JSON.stringify({ ...a.owner, attachedTo: id }),
        old: sizeOf(JSON.stringify(a.owner)),
      }));
      const growth = rewrites.reduce((n, w) => n + sizeOf(w.data) - w.old, 0);
      if (!hourly.hit(member, t) || !daily.hit(member, t))
        return refuse(429, "report-limit", WORDS.reportLimit);
      // Room is made only once every refusal check has passed: a refused report removes nothing.
      if (!makeRoom(sizeOf(JSON.stringify(report)) + growth)) return full();
      try {
        saveReport(id, report);
      } catch {
        return full();
      }
      for (const w of rewrites) {
        try {
          put(w.file, w.data);
        } catch {
          /* the picture stays unattached on disk; the report itself is stored */
        }
      }
      return { status: 201, body: { shortId: report.shortId } };
    },

    /** Her own reports, newest first. */
    listMine: (member) =>
      readReports()
        .filter((r) => r.member === member)
        .sort((a, b) => byCreated(b, a)),

    /** Unacknowledged reports after the cursor, oldest first: { reports, next }. */
    listPull(after) {
      const all = readReports()
        .filter((r) => !r.acked && typeof r.createdAt === "string")
        .sort(byCreated);
      let start = 0;
      const cur = typeof after === "string" && UUID_RE.test(after) ? readOne(after) : null;
      if (cur) {
        const i = all.findIndex((r) => byCreated(r, cur) > 0);
        start = i < 0 ? all.length : i;
      }
      const page = all.slice(start, start + PULL_PAGE);
      return { reports: page, next: all.length > start + PULL_PAGE ? page.at(-1).id : null };
    },

    /**
     * Marks reports taken and stamps `ackedAt`. They (and their pictures) are removed later, by
     * makeRoom: after ACKED_RETENTION_DAYS, or sooner when the byte cap needs the room.
     * Returns how many of the given ids are now acknowledged.
     */
    ack(ids) {
      let n = 0;
      for (const id of new Set(ids)) {
        if (typeof id !== "string" || !UUID_RE.test(id)) continue;
        const r = readOne(id);
        if (!r) continue;
        if (!r.acked) {
          try {
            saveReport(id, { ...r, acked: true, ackedAt: new Date(now()).toISOString() });
          } catch {
            continue; // not marked: the next pull offers it again
          }
        }
        n += 1;
      }
      return n;
    },
  };
}

// ── pages (server-rendered; no inline script, handler or style: the CSP forbids them) ───────────
const esc = escapeHtml;

function layout({ title, body, script = false }) {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light dark" />
    <meta name="robots" content="noindex,nofollow" />
    <title>${esc(title)}</title>
    <link rel="stylesheet" href="/report.css" />
  </head>
  <body class="rp-page">
    <main class="rp-card">
${body}
    </main>${script ? '\n    <script src="/report.js"></script>' : ""}
  </body>
</html>
`;
}

const signOutForm = `<form class="rp-inline" method="post" action="/report/logout"><button class="rp-linkbutton" type="submit">${esc(WORDS.signOut)}</button></form>`;

export function renderLoginPage({ error } = {}) {
  const e = Number(error);
  const msg = e === 1 ? WORDS.loginWrong : e === 2 ? WORDS.loginBlocked : null;
  return layout({
    title: WORDS.loginTitle,
    body: `      <h1 class="rp-title">${esc(WORDS.loginTitle)}</h1>
      ${msg ? `<p class="rp-error" role="alert">${esc(msg)}</p>` : ""}
      <form class="rp-form" method="post" action="/report/login">
        <label class="rp-label" for="name">${esc(WORDS.name)}</label>
        <input class="rp-input" id="name" name="name" type="text" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" autofocus required />
        <label class="rp-label" for="password">${esc(WORDS.password)}</label>
        <input class="rp-input" id="password" name="password" type="password" autocomplete="current-password" required />
        <button class="rp-button" type="submit">${esc(WORDS.signIn)}</button>
      </form>`,
  });
}

function choiceGroup(name, legend, options) {
  return `        <fieldset class="rp-set">
          <legend class="rp-label">${esc(legend)}</legend>
${options
  .map(
    ([value, label], i) =>
      `          <label class="rp-choice"><input type="radio" name="${name}" value="${esc(value)}"${i === 0 ? " required" : ""} /><span>${esc(label)}</span></label>`,
  )
  .join("\n")}
        </fieldset>`;
}

function textField(
  id,
  name,
  label,
  max,
  { area = false, required = false, placeholder = "" } = {},
) {
  const control = area
    ? `<textarea class="rp-input rp-area" id="${id}" name="${name}" rows="4" maxlength="${max}"${required ? " required" : ""}></textarea>`
    : `<input class="rp-input" id="${id}" name="${name}" type="text" maxlength="${max}" autocomplete="off"${required ? " required" : ""}${placeholder ? ` placeholder="${esc(placeholder)}"` : ""} />`;
  return `        <div class="rp-field">
          <label class="rp-label" for="${id}">${esc(label)}</label>
          ${control}
          <p class="rp-count" data-count-for="${id}" data-max="${max}">0 / ${max}</p>
        </div>`;
}

export function renderReportPage() {
  const msg = (attr, text) => `data-msg-${attr}="${esc(text)}"`;
  return layout({
    title: WORDS.formTitle,
    script: true,
    body: `      <header class="rp-bar"><a class="rp-link" href="/report/mine">${esc(WORDS.myReports)}</a>${signOutForm}</header>
      <h1 class="rp-title">${esc(WORDS.formTitle)}</h1>
      <p class="rp-lede">${esc(WORDS.formLede)}</p>
      <p id="rp-alert" class="rp-error" role="alert" hidden></p>
      <p id="rp-receipt" class="rp-ok" role="status" hidden>${esc(WORDS.receiptA)}<strong id="rp-receipt-id"></strong>${esc(WORDS.receiptB)}<a class="rp-link" href="/report/mine">${esc(WORDS.myReports)}</a>${esc(WORDS.receiptC)}</p>
      <form id="report-form" class="rp-form" method="post" action="/report" ${msg("signed-out", WORDS.signedOut)} ${msg("wrong-kind", WORDS.wrongKind)} ${msg("too-big", WORDS.tooBig)} ${msg("report-limit", WORDS.reportLimit)} ${msg("upload-limit", WORDS.uploadLimit)} ${msg("inbox-full", WORDS.inboxFull)} ${msg("save-failed", WORDS.saveFailed)}>
${textField("f-title", "title", WORDS.fTitle, TITLE_MAX, { required: true })}
${textField("f-doing", "doing", WORDS.fDoing, SYMPTOM_MAX, { area: true })}
${textField("f-happened", "happened", WORDS.fHappened, SYMPTOM_MAX, { area: true, required: true })}
${textField("f-expected", "expected", WORDS.fExpected, SYMPTOM_MAX, { area: true })}
${textField("f-page", "page", WORDS.fPage, PAGE_MAX, { placeholder: WORDS.pagePlaceholder })}
${choiceGroup("signedInAs", WORDS.fSignedIn, WORDS.signedInOptions)}
${choiceGroup("device", WORDS.fDevice, WORDS.deviceOptions)}
${choiceGroup("severity", WORDS.fSeverity, WORDS.severityOptions)}
        <div class="rp-field">
          <input class="rp-file" id="f-files" name="files" type="file" accept="image/png,image/jpeg,image/webp" hidden />
          <button id="rp-add" class="rp-button rp-secondary" type="button" aria-describedby="rp-shot-help">${esc(WORDS.addShot)}</button>
          <p id="rp-shot-help" class="rp-help" ${msg("shot-help", WORDS.shotHelp)} ${msg("shot-full", WORDS.shotFull)} ${msg("shot-remove", WORDS.shotRemove)}>${esc(WORDS.shotHelp)}</p>
          <ul id="rp-picked" class="rp-picked"></ul>
        </div>
        <button id="rp-send" class="rp-button" type="submit">${esc(WORDS.send)}</button>
      </form>`,
  });
}

const dayOf = (iso) =>
  typeof iso === "string" && /^\d{4}-\d{2}-\d{2}/.test(iso) ? iso.slice(0, 10) : "";

export function renderMinePage({ rows = [] } = {}) {
  const list = rows
    .map((r) => {
      const s = r.status ?? {};
      const words = s.reason ?? s.text;
      return `        <li class="rp-row">
          <p class="rp-head" data-sent="${esc(r.createdAt)}">${esc(r.shortId)} · ${esc(r.title)} · ${esc(dayOf(r.createdAt))}</p>
          <p class="rp-status rp-status-${esc(s.key)}"><strong>${esc(s.label)}</strong>${words ? ` ${esc(words)}` : ""}</p>
        </li>`;
    })
    .join("\n");
  return layout({
    title: WORDS.myReports,
    script: true,
    body: `      <header class="rp-bar"><a class="rp-link" href="/report">${esc(WORDS.formTitle)}</a>${signOutForm}</header>
      <h1 class="rp-title">${esc(WORDS.myReports)}</h1>
${rows.length ? `      <ul class="rp-list">\n${list}\n      </ul>` : `      <p class="rp-empty">${esc(WORDS.empty)}</p>`}`,
  });
}

// ── the HTTP side ───────────────────────────────────────────────────────────────────────────────
const digest = (s) => createHash("sha256").update(String(s)).digest();
const NOT_FOUND = "not found";

/**
 * @param {{ dir: string, testers?: {member: string, passwordHash: string}[], sessionSecret?: string,
 *           pullToken?: string, names: () => { names: string[], error: string|null },
 *           now?: () => number }} deps
 */
export function createIntake({
  dir,
  testers = [],
  sessionSecret,
  pullToken,
  names,
  now = Date.now,
  maxBytes,
  writeFile,
}) {
  const store = createIntakeStore({ dir, now, names, maxBytes, writeFile });
  const byName = new Map(testers.map((t) => [t.member.toLowerCase(), t]));
  const formOn = byName.size > 0 && typeof sessionSecret === "string" && sessionSecret !== "";
  const token = typeof pullToken === "string" && isStrongSecret(pullToken) ? pullToken : null;
  // Own failure limiters (never the board's): 10 per client per 15 min and a coarse 300 overall.
  // A third one keyed by the NAME tried, so a success elsewhere never clears guesses at that name.
  const failures = createFailureLimiter({ max: 10, windowMs: 900000 });
  const globalFailures = createFailureLimiter({ max: 300, windowMs: 900000 });
  const nameFailures = createFailureLimiter({ max: 10, windowMs: 900000 });
  // An unknown name still costs one scrypt run (timing tells nothing); built once, here.
  const dummy = formOn ? hashPassword("not a tester", { salt: Buffer.alloc(16, 1) }) : null;

  const testerOf = (req) => {
    const raw = parseCookies(req.headers.cookie)[TESTER_COOKIE_NAME];
    const p = sessionPayload(raw, sessionSecret, now(), "tester");
    if (!p || typeof p.member !== "string") return null;
    return byName.get(p.member.toLowerCase())?.member === p.member ? p.member : null;
  };
  const bearerOk = (req) => {
    const m = String(req.headers.authorization ?? "").match(/^Bearer\s+(\S+)$/i);
    return Boolean(m) && timingSafeEqual(digest(m[1]), digest(token));
  };

  async function handlePull(req, res, c) {
    const json = (status, body) =>
      c.send(res, status, "application/json; charset=utf-8", JSON.stringify(body));
    if (!bearerOk(req)) {
      req.resume();
      return c.text(res, 401, "unauthorized");
    }
    if (c.path === "/api/intake") {
      if (req.method !== "GET") return c.text(res, 405, "method not allowed", { allow: "GET" });
      const after = new URLSearchParams(c.query).get("after");
      if (after !== null && !UUID_RE.test(after)) return json(400, { error: "bad cursor" });
      return json(200, store.listPull(after));
    }
    if (req.method !== "POST") return c.text(res, 405, "method not allowed", { allow: "POST" });
    const { tooLarge, body } = await c.readBody(req, 64 * 1024);
    if (tooLarge) return c.text(res, 413, "request too large", { connection: "close" });
    let parsed;
    try {
      parsed = JSON.parse(body.toString("utf8"));
    } catch {
      return json(400, { error: "bad json" });
    }
    const ids = parsed?.ids;
    if (!Array.isArray(ids) || ids.length > INBOX_CAP || !ids.every((x) => typeof x === "string"))
      return json(400, { error: "ids must be a list of report ids" });
    return json(200, { acked: store.ack(ids) });
  }

  async function handleLogin(req, res, c) {
    if (!c.sameOrigin(req)) {
      req.resume();
      return c.text(res, 403, "forbidden");
    }
    const { tooLarge, body } = await c.readBody(req, LOGIN_BODY_MAX);
    if (tooLarge) return c.text(res, 413, "request too large", { connection: "close" });
    const t = now();
    const form = new URLSearchParams(body.toString("utf8"));
    const nameKey = (form.get("name") ?? "").trim().toLowerCase().slice(0, 80);
    // A blocked client or name never reaches scrypt; only failures are counted.
    if (
      failures.blocked(c.ip, t) ||
      globalFailures.blocked("*", t) ||
      nameFailures.blocked(nameKey, t)
    )
      return c.redirect(res, 303, "/report/login?e=2");
    const tester = byName.get(nameKey);
    const password = form.get("password") ?? "";
    let ok = false;
    if (tester) ok = verifyPassword(password, tester.passwordHash);
    else verifyPassword(password, dummy);
    if (!ok) {
      failures.fail(c.ip, t);
      globalFailures.fail("*", t);
      nameFailures.fail(nameKey, t);
      return c.redirect(res, 303, "/report/login?e=1");
    }
    // A success clears this client and this name only, never guesses aimed at other names.
    failures.reset(c.ip);
    nameFailures.reset(nameKey);
    const session = signSession(
      { scope: "tester", member: tester.member, exp: t + SESSION_MAX_AGE_S * 1000 },
      sessionSecret,
    );
    return c.redirect(res, 303, "/report", {
      "set-cookie": testerCookie(session, { secure: c.secure }),
    });
  }

  async function handle(req, res, c) {
    const html = (body, status = 200) => c.send(res, status, "text/html; charset=utf-8", body);
    const json = (status, body, extra) =>
      c.send(res, status, "application/json; charset=utf-8", JSON.stringify(body), extra);
    const notFound = () => c.text(res, 404, NOT_FOUND);
    const methodNot = (allow) => c.text(res, 405, "method not allowed", { allow });
    const signedOut = () => {
      req.resume();
      return json(401, { code: "signed-out", message: WORDS.signedOut });
    };

    if (c.scope === "pull") return handlePull(req, res, c);
    const { path } = c;

    if (path === "/report.css" || path === "/report.js") {
      if (req.method !== "GET") return methodNot("GET");
      const [file, type] =
        path === "/report.css"
          ? ["report.css", "text/css; charset=utf-8"]
          : ["report.js", "text/javascript; charset=utf-8"];
      return c.send(res, 200, type, await readFile(join(c.publicDir, file)));
    }

    const fileMatch = path.match(FILE_PATH_RE);
    if (fileMatch) {
      if (req.method !== "GET") return methodNot("GET");
      const rec = FILE_ID_RE.test(fileMatch[1]) ? store.readFile(fileMatch[1]) : null;
      if (!rec) return notFound();
      const member = testerOf(req);
      // The uploader, or a signed-in board user: nobody else, and the pull token does not count.
      if (!c.boardUser(req) && !(member && member === rec.member)) return notFound();
      return c.send(res, 200, rec.contentType, rec.buf, {
        "content-disposition": "inline",
        "cache-control": "private, no-store",
        "content-security-policy": "sandbox; default-src 'none'",
      });
    }

    switch (path) {
      case "/report/login": {
        if (req.method === "POST") return handleLogin(req, res, c);
        if (req.method !== "GET") return methodNot("GET, POST");
        if (testerOf(req)) return c.redirect(res, 302, "/report");
        return html(renderLoginPage({ error: new URLSearchParams(c.query).get("e") }));
      }
      case "/report/logout": {
        if (req.method !== "POST") return methodNot("POST");
        if (!c.sameOrigin(req)) {
          req.resume();
          return c.text(res, 403, "forbidden");
        }
        req.resume();
        return c.redirect(res, 303, "/report/login", {
          "set-cookie": clearTesterCookie({ secure: c.secure }),
        });
      }
      case "/report": {
        if (req.method === "GET") {
          if (!testerOf(req)) return c.redirect(res, 302, "/report/login");
          return html(renderReportPage());
        }
        if (req.method !== "POST") return methodNot("GET, POST");
        if (!c.sameOrigin(req)) {
          req.resume();
          return c.text(res, 403, "forbidden");
        }
        const member = testerOf(req);
        if (!member) return signedOut();
        if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) {
          req.resume();
          return c.text(res, 415, "unsupported media type");
        }
        const { tooLarge, body } = await c.readBody(req, REPORT_BODY_MAX);
        if (tooLarge)
          return json(
            413,
            { code: "save-failed", message: WORDS.saveFailed },
            { connection: "close" },
          );
        let input;
        try {
          input = JSON.parse(body.toString("utf8"));
        } catch {
          return json(400, { code: "save-failed", message: WORDS.saveFailed });
        }
        const r = store.submitReport(member, input);
        return json(r.status, r.body);
      }
      case "/report/upload": {
        if (req.method !== "POST") return methodNot("POST");
        if (!c.sameOrigin(req)) {
          req.resume();
          return c.text(res, 403, "forbidden");
        }
        const member = testerOf(req);
        if (!member) return signedOut();
        if (!store.takeUploadSlot(member)) {
          req.resume();
          return json(429, { code: "upload-limit", message: WORDS.uploadLimit });
        }
        const { tooLarge, body } = await c.readBody(req, UPLOAD_MAX_BYTES);
        if (tooLarge)
          return json(413, { code: "too-big", message: WORDS.tooBig }, { connection: "close" });
        const r = store.saveUpload(member, body);
        return json(r.status, r.body);
      }
      case "/report/mine": {
        if (req.method !== "GET") return methodNot("GET");
        const member = testerOf(req);
        if (!member) return c.redirect(res, 302, "/report/login");
        const snapshot = c.getSnapshot?.();
        const rows = store.listMine(member).map((r) => ({
          shortId: r.shortId,
          title: r.title,
          createdAt: r.createdAt,
          status: foldStatus(r.id, snapshot),
        }));
        return html(renderMinePage({ rows }));
      }
      default:
        return notFound();
    }
  }

  return {
    store,
    formOn,
    pullOn: token !== null,
    /** Whether this scope has anything to serve; a scope that is off is the plain 404. */
    serves: (scope) => (scope === "tester" ? formOn : scope === "pull" ? token !== null : false),
    handle,
  };
}
