// W-1508 PR-G: the tester report form over HTTP (T11 scope, T12 pull, T13 uploads, T18 My reports,
// sign-in, cookies). One real server per test on port 0, one temp inbox per test.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { hashPassword, sessionPayload, signSession } from "../lib/auth.mjs";
import { createIntake } from "../lib/intake.mjs";
import { createMonitorServer } from "../server.mjs";

const publicDir = join(dirname(fileURLToPath(import.meta.url)), "..", "public");
const SECRET = "ab".repeat(32);
const OTHER_SECRET = "cd".repeat(32);
const PULL = "9f".repeat(32);
const BOARD_PW = "board password one";
const T1_PW = "tester one password";
const T2_PW = "tester two password";
const BOARD_HASH = hashPassword(BOARD_PW);
const T1 = { member: "tester-1", passwordHash: hashPassword(T1_PW) };
const T2 = { member: "tester-2", passwordHash: hashPassword(T2_PW) };
const NOT_FOUND = "not found";

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from(
    "0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cfc0f01f0005000201a52d57e90000000049454e44ae426082",
    "hex",
  ),
]);
const JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
  Buffer.from("JFIF"),
  Buffer.alloc(20),
]);
const WEBP = Buffer.concat([
  Buffer.from("RIFF"),
  Buffer.from([40, 0, 0, 0]),
  Buffer.from("WEBPVP8 "),
  Buffer.alloc(24),
]);

const decode = (h) =>
  h
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

function request(port, { method = "GET", path = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method, headers }, (r) => {
      const chunks = [];
      r.on("data", (c) => chunks.push(c));
      r.on("end", () => {
        const raw = Buffer.concat(chunks);
        resolve({ status: r.statusCode, headers: r.headers, raw, body: raw.toString("utf8") });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const testerToken = (member, secret = SECRET, exp = Date.now() + 3650 * 86400_000) =>
  signSession({ scope: "tester", member, exp }, secret);
const tcookie = (member, secret) => ({ cookie: `ops_tester=${testerToken(member, secret)}` });
const bcookie = () => ({
  cookie: `ops_session=${signSession({ exp: Date.now() + 3600_000 }, SECRET)}`,
});

async function boot(over = {}) {
  const dir = over.dir ?? mkdtempSync(join(tmpdir(), "intake-http-"));
  let snap = over.snapshot ?? {
    generatedAt: "2026-11-29T10:00:00.000Z",
    items: [],
    bugs: [],
    sources: { bugs: { ok: true } },
  };
  const intake =
    over.intake === null
      ? null
      : createIntake({
          dir,
          testers: over.testers ?? [T1, T2],
          sessionSecret: SECRET,
          pullToken: "pullToken" in over ? over.pullToken : PULL,
          names: over.names ?? (() => ({ names: ["acme"], error: null })),
          ...(over.now ? { now: over.now } : {}),
          ...(over.maxBytes ? { maxBytes: over.maxBytes } : {}),
        });
  const server = createMonitorServer({
    getSnapshot: () => snap,
    subscribe: () => () => {},
    publicDir,
    auth: { passwordHash: BOARD_HASH, sessionSecret: SECRET },
    intake,
    log: () => {},
  });
  const port = await new Promise((res) =>
    server.listen(0, "127.0.0.1", () => res(server.address().port)),
  );
  const h = {
    dir,
    port,
    setSnapshot: (s) => (snap = s),
    req: (o) => request(port, o),
    close: () => {
      server.close();
      server.closeAllConnections?.();
    },
  };
  return h;
}
async function withServer(over, fn) {
  const h = await boot(over);
  try {
    await fn(h);
  } finally {
    h.close();
  }
}

const reportBody = (over = {}) =>
  JSON.stringify({
    title: "Cannot save order",
    doing: "Saving an order",
    happened: "Nothing happened",
    expected: "It saves",
    page: "https://app.example.com/orders",
    signedInAs: "staff",
    device: "phone",
    severity: "stops",
    files: [],
    ...over,
  });
const postReport = (h, who, over, headers = {}) =>
  h.req({
    method: "POST",
    path: "/report",
    headers: { "content-type": "application/json", ...(who ? tcookie(who) : {}), ...headers },
    body: reportBody(over),
  });
const upload = (h, who, buf, headers = {}) =>
  h.req({
    method: "POST",
    path: "/report/upload",
    headers: {
      "content-type": "application/octet-stream",
      ...(who ? tcookie(who) : {}),
      ...headers,
    },
    body: buf,
  });
const reportsOnDisk = (dir) =>
  existsSync(join(dir, "reports")) ? readdirSync(join(dir, "reports")) : [];
const filesOnDisk = (dir) =>
  existsSync(join(dir, "files")) ? readdirSync(join(dir, "files")) : [];

// ── the form is off ─────────────────────────────────────────────────────────────────────────────
test("form off: every tester path and the pull paths are the plain 404, whatever is sent", async () => {
  for (const over of [{ intake: null }, { testers: [], pullToken: undefined }]) {
    await withServer(over, async (h) => {
      const base = await h.req({ path: "/nope", headers: bcookie() }); // the board's own unknown-path 404
      assert.equal(base.status, 404);
      for (const [method, path] of [
        ["GET", "/report"],
        ["GET", "/report/login"],
        ["POST", "/report/login"],
        ["POST", "/report"],
        ["POST", "/report/upload"],
        ["GET", "/report/mine"],
        ["GET", "/report.css"],
        ["GET", "/report.js"],
        ["GET", `/report/file/${"a".repeat(32)}`],
        ["GET", "/api/intake"],
        ["POST", "/api/intake/ack"],
      ]) {
        for (const headers of [
          {},
          tcookie("tester-1"),
          bcookie(),
          { authorization: `Bearer ${PULL}` },
        ]) {
          const r = await h.req({ method, path, headers });
          assert.equal(r.status, 404, `${method} ${path}`);
          assert.equal(r.body, base.body, "the body never says why");
          assert.equal(r.body, NOT_FOUND);
        }
      }
    });
  }
});

// ── T11: scope ──────────────────────────────────────────────────────────────────────────────────
test("T11: a tester cookie gets nothing from the board, exactly what no cookie gets", async () => {
  await withServer({}, async (h) => {
    for (const path of ["/api/snapshot", "/api/anything", "/sse", "/app.js"]) {
      const none = await h.req({ path });
      const tester = await h.req({ path, headers: tcookie("tester-1") });
      assert.equal(none.status, 401, path);
      assert.equal(tester.status, 401, path);
      assert.equal(tester.body, none.body);
    }
    for (const path of ["/", "/nope", "/index.html"]) {
      const none = await h.req({ path });
      const tester = await h.req({ path, headers: tcookie("tester-1") });
      assert.equal(none.status, 302, path);
      assert.equal(tester.status, none.status, path);
      assert.equal(tester.headers.location, "/login");
    }
    // the public health check stays open to everyone
    for (const headers of [{}, tcookie("tester-1"), bcookie()]) {
      const r = await h.req({ path: "/api/health", headers });
      assert.equal(r.status, 200);
    }
    // the board still works for the board
    assert.equal((await h.req({ path: "/api/snapshot", headers: bcookie() })).status, 200);
    // a tester token smuggled into the board cookie, and a board token into the tester cookie
    const smuggled = { cookie: `ops_session=${testerToken("tester-1")}` };
    assert.equal((await h.req({ path: "/api/snapshot", headers: smuggled })).status, 401);
    const wrongWay = {
      cookie: `ops_tester=${signSession({ exp: Date.now() + 3600_000 }, SECRET)}`,
    };
    const r = await h.req({ path: "/report", headers: wrongWay });
    assert.equal(r.status, 302);
    assert.equal(r.headers.location, "/report/login");
  });
});

test("T11: /report opens for a tester, not for the board cookie, a forged token or a removed tester", async () => {
  await withServer({ testers: [T1] }, async (h) => {
    const ok = await h.req({ path: "/report", headers: tcookie("tester-1") });
    assert.equal(ok.status, 200);
    assert.match(ok.headers["content-type"], /text\/html/);
    assert.ok(decode(ok.body).includes("Report a problem"));
    for (const [what, headers] of [
      ["no cookie", {}],
      ["board cookie", bcookie()],
      ["forged by another secret", tcookie("tester-1", OTHER_SECRET)],
      ["a tester who is no longer configured", tcookie("tester-2")],
      [
        "an expired token",
        { cookie: `ops_tester=${testerToken("tester-1", SECRET, Date.now() - 1000)}` },
      ],
      ["garbage", { cookie: "ops_tester=abc.def" }],
    ]) {
      for (const path of ["/report", "/report/mine"]) {
        const r = await h.req({ path, headers });
        assert.equal(r.status, 302, `${what} ${path}`);
        assert.equal(r.headers.location, "/report/login", `${what} ${path}`);
      }
      assert.equal((await postReport(h, null, {}, headers)).status, 401, `${what} post`);
      assert.equal((await upload(h, null, PNG, headers)).status, 401, `${what} upload`);
    }
    // an unknown name under the form's own prefix is a 404, with or without a session
    for (const headers of [{}, tcookie("tester-1"), bcookie()]) {
      for (const path of ["/report/admin", "/report/", "/report.map", "/report/x/y"]) {
        const r = await h.req({ path, headers });
        assert.equal(r.status, 404, path);
        assert.equal(r.body, NOT_FOUND);
      }
    }
    assert.equal(reportsOnDisk(h.dir).length, 0);
  });
});

test("T11: the form's stylesheet and script are open; headers are the board's, with the same CSP", async () => {
  await withServer({}, async (h) => {
    const css = await h.req({ path: "/report.css" });
    assert.equal(css.status, 200);
    assert.match(css.headers["content-type"], /text\/css/);
    const js = await h.req({ path: "/report.js" });
    assert.equal(js.status, 200);
    assert.match(js.headers["content-type"], /javascript/);
    const page = await h.req({ path: "/report", headers: tcookie("tester-1") });
    assert.match(page.headers["content-security-policy"], /script-src 'self'/);
    assert.equal(page.headers["x-content-type-options"], "nosniff");
    assert.equal(page.headers["cache-control"], "no-store");
    // the script holds no token and no key, and no inline script is needed
    assert.ok(!/ops_session|ops_tester|Bearer|OPS_/.test(js.body));
    assert.equal((await h.req({ method: "POST", path: "/report.css" })).status, 405);
  });
});

// ── T12: the pull endpoints ─────────────────────────────────────────────────────────────────────
test("T12: only the bearer token opens the pull endpoints", async () => {
  await withServer({}, async (h) => {
    const callers = [
      ["no auth", {}],
      ["board cookie", bcookie()],
      ["tester cookie", tcookie("tester-1")],
      ["wrong bearer", { authorization: `Bearer ${"1".repeat(64)}` }],
      ["bearer of another length", { authorization: "Bearer x" }],
      ["empty bearer", { authorization: "Bearer " }],
      ["basic auth", { authorization: `Basic ${PULL}` }],
      ["token without scheme", { authorization: PULL }],
      ["both cookies and a wrong bearer", { ...tcookie("tester-1"), authorization: "Bearer nope" }],
    ];
    for (const [what, headers] of callers) {
      assert.equal((await h.req({ path: "/api/intake", headers })).status, 401, what);
      assert.equal(
        (
          await h.req({
            method: "POST",
            path: "/api/intake/ack",
            headers: { ...headers, "content-type": "application/json" },
            body: '{"ids":[]}',
          })
        ).status,
        401,
        `${what} ack`,
      );
    }
    const ok = await h.req({ path: "/api/intake", headers: { authorization: `Bearer ${PULL}` } });
    assert.equal(ok.status, 200);
    assert.match(ok.headers["content-type"], /application\/json/);
    assert.deepEqual(JSON.parse(ok.body), { reports: [], next: null });
    assert.equal(
      (
        await h.req({
          method: "POST",
          path: "/api/intake",
          headers: { authorization: `Bearer ${PULL}` },
        })
      ).status,
      405,
    );
  });
});

test("T12: no pull token, or a weak one, and the pull paths are 404", async () => {
  for (const pullToken of [undefined, "", "short", "abc123"]) {
    await withServer({ pullToken }, async (h) => {
      for (const headers of [{}, { authorization: `Bearer ${pullToken ?? PULL}` }]) {
        assert.equal((await h.req({ path: "/api/intake", headers })).status, 404);
        assert.equal(
          (await h.req({ method: "POST", path: "/api/intake/ack", headers })).status,
          404,
        );
      }
      // the form itself still works
      assert.equal((await h.req({ path: "/report", headers: tcookie("tester-1") })).status, 200);
    });
  }
});

test("T12: list, cursor and ack through HTTP", async () => {
  await withServer({}, async (h) => {
    for (const t of ["a", "b", "c"]) {
      const r = await postReport(h, "tester-1", { title: `title ${t}` });
      assert.equal(r.status, 201);
      await new Promise((res) => setTimeout(res, 5));
    }
    const bearer = { authorization: `Bearer ${PULL}` };
    const list = JSON.parse((await h.req({ path: "/api/intake", headers: bearer })).body);
    assert.deepEqual(
      list.reports.map((r) => r.title),
      ["title a", "title b", "title c"],
    );
    const after = JSON.parse(
      (await h.req({ path: `/api/intake?after=${list.reports[0].id}`, headers: bearer })).body,
    );
    assert.deepEqual(
      after.reports.map((r) => r.title),
      ["title b", "title c"],
    );
    const ack = await h.req({
      method: "POST",
      path: "/api/intake/ack",
      headers: { ...bearer, "content-type": "application/json" },
      body: JSON.stringify({ ids: [list.reports[0].id, list.reports[1].id] }),
    });
    assert.equal(ack.status, 200);
    assert.equal(JSON.parse(ack.body).acked, 2);
    const left = JSON.parse((await h.req({ path: "/api/intake", headers: bearer })).body);
    assert.deepEqual(
      left.reports.map((r) => r.title),
      ["title c"],
    );
    const bad = await h.req({
      method: "POST",
      path: "/api/intake/ack",
      headers: { ...bearer, "content-type": "application/json" },
      body: "{nope",
    });
    assert.equal(bad.status, 400);
    const bad2 = await h.req({
      method: "POST",
      path: "/api/intake/ack",
      headers: { ...bearer, "content-type": "application/json" },
      body: '{"ids":"x"}',
    });
    assert.equal(bad2.status, 400);
  });
});

// ── T13: uploads ────────────────────────────────────────────────────────────────────────────────
test("T13: HTML named shot.png, an SVG, a GIF, a too-big PNG: refused, nothing stored", async () => {
  await withServer({}, async (h) => {
    const wrong = "That file isn't a PNG, JPG or WebP picture. Try another file.";
    for (const [what, buf, ctype] of [
      ["html named shot.png", Buffer.from("<!doctype html><script>alert(1)</script>"), "image/png"],
      [
        "svg",
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="x()"></svg>'),
        "image/svg+xml",
      ],
      ["gif", Buffer.from("GIF89a\x01\x00\x01\x00"), "image/gif"],
      ["pdf", Buffer.from("%PDF-1.7 ..."), "application/pdf"],
      ["empty", Buffer.alloc(0), "image/png"],
    ]) {
      const r = await upload(h, "tester-1", buf, {
        "content-type": ctype,
        "x-file-name": "shot.png",
      });
      assert.equal(r.status, 415, what);
      assert.equal(JSON.parse(r.body).message, wrong, what);
    }
    const big = Buffer.concat([PNG, Buffer.alloc(6 * 1024 * 1024)]);
    const r = await upload(h, "tester-1", big, { "content-type": "image/png" });
    assert.equal(r.status, 413);
    assert.equal(JSON.parse(r.body).message, "That picture is over 5 MB. Try a smaller one.");
    assert.deepEqual(filesOnDisk(h.dir), [], "the files folder is empty");
  });
});

test("T13: a real PNG, a JPEG and a WebP are stored; the exact 5 MB limit is the edge", async () => {
  await withServer({}, async (h) => {
    const ids = [];
    for (const [buf, ext] of [
      [PNG, "png"],
      [JPEG, "jpg"],
      [WEBP, "webp"],
    ]) {
      const r = await upload(h, "tester-1", buf);
      assert.equal(r.status, 201, ext);
      const { fileId } = JSON.parse(r.body);
      assert.match(fileId, /^[0-9a-f]{32}$/);
      assert.ok(filesOnDisk(h.dir).includes(`${fileId}.${ext}`), ext);
      assert.deepEqual(
        JSON.parse(readFileSync(join(h.dir, "files", `${fileId}.json`), "utf8")).member,
        "tester-1",
      );
      ids.push(fileId);
    }
    const edge = Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024 - PNG.length)]);
    assert.equal(edge.length, 5 * 1024 * 1024);
    assert.equal((await upload(h, "tester-1", edge)).status, 201);
    assert.equal(
      (await upload(h, "tester-1", Buffer.concat([edge, Buffer.from([0])]))).status,
      413,
    );
  });
});

test("T13: a picture is served only to its uploader and to a board user, as a fixed image type", async () => {
  await withServer({}, async (h) => {
    const { fileId } = JSON.parse((await upload(h, "tester-1", PNG)).body);
    const path = `/report/file/${fileId}`;
    for (const [who, headers] of [
      ["the uploader", tcookie("tester-1")],
      ["a board user", bcookie()],
    ]) {
      const r = await h.req({ path, headers });
      assert.equal(r.status, 200, who);
      assert.equal(r.headers["content-type"], "image/png");
      assert.equal(r.headers["x-content-type-options"], "nosniff");
      assert.equal(r.headers["content-disposition"], "inline");
      assert.equal(r.headers["cache-control"], "private, no-store");
      assert.match(r.headers["content-security-policy"], /sandbox/);
      assert.ok(r.raw.equals(PNG), who);
    }
    for (const [who, headers] of [
      ["another tester", tcookie("tester-2")],
      ["no one", {}],
      ["the pull token", { authorization: `Bearer ${PULL}` }],
    ]) {
      const r = await h.req({ path, headers });
      assert.equal(r.status, 404, who);
      assert.equal(r.body, NOT_FOUND);
    }
    for (const bad of [
      "/report/file/../x",
      "/report/file/..%2fx",
      "/report/file/%2e%2e%2f%2e%2e%2fserver.mjs",
      "/report/file/",
      "/report/file/short",
      `/report/file/${"0".repeat(32)}`,
      `/report/file/${fileId}.json`,
      `/report/file/${fileId.toUpperCase()}`,
    ]) {
      for (const headers of [tcookie("tester-1"), bcookie()]) {
        const r = await h.req({ path: bad, headers });
        assert.equal(r.status, 404, bad);
      }
    }
    // each kind has its own fixed type
    const j = JSON.parse((await upload(h, "tester-1", JPEG)).body).fileId;
    const w = JSON.parse((await upload(h, "tester-1", WEBP)).body).fileId;
    assert.equal(
      (await h.req({ path: `/report/file/${j}`, headers: tcookie("tester-1") })).headers[
        "content-type"
      ],
      "image/jpeg",
    );
    assert.equal(
      (await h.req({ path: `/report/file/${w}`, headers: tcookie("tester-1") })).headers[
        "content-type"
      ],
      "image/webp",
    );
  });
});

test("T13: the 61st upload in an hour is refused over HTTP with the upload-limit line", async () => {
  let t = Date.parse("2026-11-29T10:00:00Z");
  await withServer({ now: () => t }, async (h) => {
    for (let i = 0; i < 60; i++)
      assert.equal((await upload(h, "tester-1", PNG)).status, 201, `upload ${i}`);
    const r = await upload(h, "tester-1", PNG);
    assert.equal(r.status, 429);
    assert.equal(
      JSON.parse(r.body).message,
      "You've added a lot of pictures for now. Try again in an hour.",
    );
    assert.equal(
      filesOnDisk(h.dir).length,
      120,
      "60 pictures and 60 owner records, nothing for the 61st",
    );
    t += 3600_000 + 1000;
    // the tester cookie must still be valid at the injected time (it was minted against the real clock)
    assert.equal((await upload(h, "tester-2", PNG)).status, 201);
  });
});

// ── posting a report ────────────────────────────────────────────────────────────────────────────
test("a report is stored masked, with a receipt id, and the receipt line asks for nothing else", async () => {
  await withServer({}, async (h) => {
    const r = await postReport(h, "tester-1", {
      title: "Acme order is stuck",
      happened: "Write to boss@outside-company.com about Acme",
    });
    assert.equal(r.status, 201);
    const { shortId } = JSON.parse(r.body);
    assert.match(shortId, /^R-[0-9A-Z]{6}$/);
    assert.match(r.headers["content-type"], /application\/json/);
    const [file] = reportsOnDisk(h.dir);
    const raw = readFileSync(join(h.dir, "reports", file), "utf8");
    assert.ok(!/acme/i.test(raw) && !raw.includes("outside-company.com"));
    const saved = JSON.parse(raw);
    assert.equal(saved.shortId, shortId);
    assert.equal(saved.member, "tester-1");
    assert.equal(saved.device, "phone");
    assert.equal(saved.acked, false);
  });
});

test("posting: bad input is a 400, a big body a 413, other types a 415, cross-site a 403; nothing stored", async () => {
  await withServer({}, async (h) => {
    for (const over of [
      { title: "" },
      { happened: "" },
      { severity: "huge" },
      { device: "tablet" },
      { signedInAs: "owner" },
      { title: "x".repeat(141) },
      { doing: "x".repeat(1001) },
      { page: "x".repeat(201) },
      { files: ["a", "b", "c", "d"] },
    ]) {
      const r = await postReport(h, "tester-1", over);
      assert.equal(r.status, 400, JSON.stringify(over).slice(0, 50));
      assert.equal(typeof JSON.parse(r.body).message, "string");
    }
    const huge = await h.req({
      method: "POST",
      path: "/report",
      headers: { "content-type": "application/json", ...tcookie("tester-1") },
      body: reportBody({ doing: "x".repeat(40_000) }),
    });
    assert.equal(huge.status, 413);
    const notJson = await h.req({
      method: "POST",
      path: "/report",
      headers: { "content-type": "application/x-www-form-urlencoded", ...tcookie("tester-1") },
      body: "title=x",
    });
    assert.equal(notJson.status, 415);
    const broken = await h.req({
      method: "POST",
      path: "/report",
      headers: { "content-type": "application/json", ...tcookie("tester-1") },
      body: "{nope",
    });
    assert.equal(broken.status, 400);
    const cross = await postReport(h, "tester-1", {}, { origin: "https://evil.example.com" });
    assert.equal(cross.status, 403);
    const site = await postReport(h, "tester-1", {}, { "sec-fetch-site": "cross-site" });
    assert.equal(site.status, 403);
    const crossUp = await upload(h, "tester-1", PNG, { origin: "https://evil.example.com" });
    assert.equal(crossUp.status, 403);
    assert.deepEqual(reportsOnDisk(h.dir), []);
    assert.deepEqual(filesOnDisk(h.dir), []);
    assert.equal(
      (await h.req({ path: "/report", method: "PUT", headers: tcookie("tester-1") })).status,
      405,
    );
  });
});

test("posting with pictures: only the tester's own, unattached ones", async () => {
  await withServer({}, async (h) => {
    const a = JSON.parse((await upload(h, "tester-1", PNG)).body).fileId;
    const b = JSON.parse((await upload(h, "tester-2", PNG)).body).fileId;
    assert.equal(
      (await postReport(h, "tester-1", { files: [b] })).status,
      400,
      "someone else's picture",
    );
    assert.equal(
      (await postReport(h, "tester-1", { files: [a, a] })).status,
      400,
      "twice in one report",
    );
    assert.equal((await postReport(h, "tester-1", { files: ["../x"] })).status, 400);
    const ok = await postReport(h, "tester-1", { files: [a] });
    assert.equal(ok.status, 201);
    assert.equal((await postReport(h, "tester-1", { files: [a] })).status, 400, "already attached");
    const saved = JSON.parse(readFileSync(join(h.dir, "reports", reportsOnDisk(h.dir)[0]), "utf8"));
    assert.deepEqual(saved.files, [{ id: a, type: "png" }]);
  });
});

test("T15 over HTTP: an unreadable names list refuses the report with the plain line", async () => {
  await withServer(
    { names: () => ({ names: [], error: "client-names.json does not parse" }) },
    async (h) => {
      const r = await postReport(h, "tester-1", {});
      assert.equal(r.status, 503);
      assert.equal(
        JSON.parse(r.body).message,
        "We couldn't save your report. Try again in a few minutes.",
      );
      assert.deepEqual(reportsOnDisk(h.dir), []);
    },
  );
});

test("the 31st report in an hour is a 429 with the limit line", async () => {
  await withServer({}, async (h) => {
    for (let i = 0; i < 30; i++)
      assert.equal(
        (await postReport(h, "tester-1", { title: `r${i}` })).status,
        201,
        `report ${i}`,
      );
    const r = await postReport(h, "tester-1", {});
    assert.equal(r.status, 429);
    assert.equal(
      JSON.parse(r.body).message,
      "You've sent a lot of reports for now. Try again in an hour.",
    );
    assert.equal((await postReport(h, "tester-2", {})).status, 201);
  });
});

// ── sign-in ─────────────────────────────────────────────────────────────────────────────────────
const form = (o) => new URLSearchParams(o).toString();
const login = (h, o, headers = {}) =>
  h.req({
    method: "POST",
    path: "/report/login",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: form(o),
  });

test("sign-in: the right name and password set the tester cookie; the cookie works", async () => {
  await withServer({}, async (h) => {
    const r = await login(h, { name: "tester-1", password: T1_PW });
    assert.equal(r.status, 303);
    assert.equal(r.headers.location, "/report");
    const set = r.headers["set-cookie"].find((c) => c.startsWith("ops_tester="));
    assert.ok(set);
    for (const part of ["HttpOnly", "SameSite=Lax", "Path=/report", "Max-Age=2592000"])
      assert.ok(set.includes(part), part);
    assert.ok(!set.includes("Secure"), "plain http: no Secure");
    const token = /^ops_tester=([^;]+)/.exec(set)[1];
    const payload = sessionPayload(token, SECRET, Date.now(), "tester");
    assert.equal(payload.member, "tester-1");
    assert.equal(payload.scope, "tester");
    assert.ok(payload.exp > Date.now() + 29 * 86400_000);
    assert.equal(
      (await h.req({ path: "/report", headers: { cookie: `ops_tester=${token}` } })).status,
      200,
    );
    // a signed-in tester who opens the sign-in page goes to the form
    const again = await h.req({
      path: "/report/login",
      headers: { cookie: `ops_tester=${token}` },
    });
    assert.equal(again.status, 302);
    assert.equal(again.headers.location, "/report");
    // the name is not case-sensitive, her cookie says the configured name
    const up = await login(h, { name: "  TESTER-2 ", password: T2_PW });
    assert.equal(up.status, 303);
    assert.equal(
      sessionPayload(
        /^ops_tester=([^;]+)/.exec(up.headers["set-cookie"][0])[1],
        SECRET,
        Date.now(),
        "tester",
      ).member,
      "tester-2",
    );
  });
});

test("sign-in: Secure under https (cloud proxy header)", async () => {
  await withServer({}, async (h) => {
    const r = await login(
      h,
      { name: "tester-1", password: T1_PW },
      { "x-forwarded-proto": "https" },
    );
    assert.equal(r.status, 303);
    assert.ok(
      r.headers["set-cookie"].find((c) => c.startsWith("ops_tester=")).endsWith("; Secure"),
    );
    const out = await h.req({
      method: "POST",
      path: "/report/logout",
      headers: { "x-forwarded-proto": "https", ...tcookie("tester-1") },
    });
    assert.equal(out.status, 303);
    assert.ok(out.headers["set-cookie"][0].endsWith("; Secure"));
  });
});

test("sign-in: wrong name or password, unknown name, empty: e=1 with the plain line", async () => {
  await withServer({}, async (h) => {
    for (const o of [
      { name: "tester-1", password: "wrong password" },
      { name: "nobody", password: T1_PW },
      { name: "tester-1", password: "" },
      { name: "", password: "" },
      { password: T1_PW },
    ]) {
      const r = await login(h, o);
      assert.equal(r.status, 303, JSON.stringify(Object.keys(o)));
      assert.equal(r.headers.location, "/report/login?e=1");
      assert.ok(!r.headers["set-cookie"], "no cookie on a failure");
    }
    const page = await h.req({ path: "/report/login?e=1" });
    assert.equal(page.status, 200);
    assert.ok(decode(page.body).includes("That name and password don't match. Try again."));
    assert.ok(!decode(page.body).includes("Too many tries"));
  });
});

test("sign-in: ten failures from one client block it, even a correct password; e=2 line", async () => {
  await withServer({}, async (h) => {
    for (let i = 0; i < 10; i++) {
      const r = await login(h, { name: i % 2 ? "tester-1" : "ghost", password: "wrong password" });
      assert.equal(r.headers.location, "/report/login?e=1", `try ${i}`);
    }
    const blocked = await login(h, { name: "tester-1", password: T1_PW });
    assert.equal(blocked.status, 303);
    assert.equal(blocked.headers.location, "/report/login?e=2");
    assert.ok(!blocked.headers["set-cookie"]);
    const page = await h.req({ path: "/report/login?e=2" });
    assert.ok(decode(page.body).includes("Too many tries. Wait 15 minutes, then try again."));
  });
});

test("sign-in: ten tester failures never lock the board login (own limiters, keyed apart)", async () => {
  await withServer({}, async (h) => {
    for (let i = 0; i < 10; i++) await login(h, { name: "tester-1", password: "wrong password" });
    assert.equal(
      (await login(h, { name: "tester-1", password: T1_PW })).headers.location,
      "/report/login?e=2",
    );
    const board = await h.req({
      method: "POST",
      path: "/login",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form({ password: BOARD_PW }),
    });
    assert.equal(board.status, 303);
    assert.equal(board.headers.location, "/");
    assert.ok(board.headers["set-cookie"].some((c) => c.startsWith("ops_session=")));
  });
});

test("sign-in: ten board failures never lock a tester out either", async () => {
  await withServer({}, async (h) => {
    for (let i = 0; i < 10; i++)
      await h.req({
        method: "POST",
        path: "/login",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form({ password: "wrong" }),
      });
    assert.equal(
      (await login(h, { name: "tester-1", password: T1_PW })).headers.location,
      "/report",
    );
  });
});

test("sign-in and sign-out refuse cross-site posts and oversize bodies", async () => {
  await withServer({}, async (h) => {
    const cross = await login(
      h,
      { name: "tester-1", password: T1_PW },
      { origin: "https://evil.example.com" },
    );
    assert.equal(cross.status, 403);
    assert.ok(!cross.headers["set-cookie"]);
    const big = await h.req({
      method: "POST",
      path: "/report/login",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `name=tester-1&password=${"x".repeat(9000)}`,
    });
    assert.equal(big.status, 413);
    const out = await h.req({
      method: "POST",
      path: "/report/logout",
      headers: { origin: "https://evil.example.com", ...tcookie("tester-1") },
    });
    assert.equal(out.status, 403);
    const ok = await h.req({
      method: "POST",
      path: "/report/logout",
      headers: tcookie("tester-1"),
    });
    assert.equal(ok.status, 303);
    assert.equal(ok.headers.location, "/report/login");
    const set = ok.headers["set-cookie"][0];
    assert.ok(
      /^ops_tester=;/.test(set) && set.includes("Max-Age=0") && set.includes("Path=/report"),
    );
    assert.equal((await h.req({ path: "/report/login", method: "PUT" })).status, 405);
  });
});

// ── T18: My reports ─────────────────────────────────────────────────────────────────────────────
async function sendAs(h, who, title) {
  const r = await postReport(h, who, { title });
  assert.equal(r.status, 201);
  const { shortId } = JSON.parse(r.body);
  const file = reportsOnDisk(h.dir)
    .map((f) => JSON.parse(readFileSync(join(h.dir, "reports", f), "utf8")))
    .find((x) => x.shortId === shortId);
  await new Promise((res) => setTimeout(res, 5));
  return file;
}

test("T18: two testers, one report each: each sees only her own", async () => {
  await withServer({}, async (h) => {
    const a = await sendAs(h, "tester-1", "Title of the first tester");
    const b = await sendAs(h, "tester-2", "Title of the second tester");
    const mine1 = decode(
      (await h.req({ path: "/report/mine", headers: tcookie("tester-1") })).body,
    );
    const mine2 = decode(
      (await h.req({ path: "/report/mine", headers: tcookie("tester-2") })).body,
    );
    assert.ok(mine1.includes(a.shortId) && mine1.includes("Title of the first tester"));
    assert.ok(!mine1.includes(b.shortId) && !mine1.includes("Title of the second tester"));
    assert.ok(mine2.includes(b.shortId) && mine2.includes("Title of the second tester"));
    assert.ok(!mine2.includes(a.shortId) && !mine2.includes("Title of the first tester"));
    assert.ok(
      mine1.includes(`${a.shortId} · Title of the first tester · ${a.createdAt.slice(0, 10)}`),
    );
    assert.ok(mine1.includes("Received") && mine1.includes("We have it and will look at it."));
  });
});

test("T18: the empty state, and newest first", async () => {
  await withServer({}, async (h) => {
    const empty = decode(
      (await h.req({ path: "/report/mine", headers: tcookie("tester-1") })).body,
    );
    for (const w of ["My reports", "You haven't sent any reports yet.", "Sign out"])
      assert.ok(empty.includes(w), w);
    const first = await sendAs(h, "tester-1", "Older one");
    const second = await sendAs(h, "tester-1", "Newer one");
    const html = decode((await h.req({ path: "/report/mine", headers: tcookie("tester-1") })).body);
    assert.ok(!html.includes("You haven't sent any reports yet."));
    assert.ok(html.indexOf(second.shortId) < html.indexOf(first.shortId), "newest first");
  });
});

test("T18: the four statuses fold from the snapshot the server holds", async () => {
  await withServer({}, async (h) => {
    const r0 = await sendAs(h, "tester-1", "Report waiting");
    const r1 = await sendAs(h, "tester-1", "Report as draft");
    const r2 = await sendAs(h, "tester-1", "Report accepted");
    const r3 = await sendAs(h, "tester-1", "Report fixed");
    const r4 = await sendAs(h, "tester-1", "Report rejected");
    const it = (r, over) => ({
      id: `I-${r.shortId}`,
      status: "draft",
      tags: [`intake:${r.id}`],
      related: [],
      ...over,
    });
    h.setSnapshot({
      generatedAt: "2026-11-29T10:00:00.000Z",
      sources: { bugs: { ok: true } },
      bugs: [
        { id: "B1501", fix: { state: "none" } },
        { id: "B1502", fix: { state: "deployed" } },
      ],
      items: [
        it(r1),
        it(r2, { status: "dropped", tags: [`intake:${r2.id}`, "promoted"], related: ["B1501"] }),
        it(r3, { status: "dropped", tags: [`intake:${r3.id}`, "promoted"], related: ["B1502"] }),
        it(r4, {
          status: "dropped",
          tags: [`intake:${r4.id}`, "rejected"],
          rejectReason: "It <b>works</b> as designed.",
        }),
        { id: "unrelated", status: "building", tags: [], related: [] },
      ],
    });
    const raw = (await h.req({ path: "/report/mine", headers: tcookie("tester-1") })).body;
    assert.ok(!raw.includes("<b>works</b>"), "the reason is escaped");
    const html = decode(raw);
    const rowOf = (r) => {
      const at = html.indexOf(r.shortId);
      assert.ok(at >= 0, r.shortId);
      const rest = html.slice(at + 1);
      const next = rest.search(/R-[0-9A-Z]{6} · /);
      return html.slice(at, next < 0 ? undefined : at + 1 + next);
    };
    assert.ok(
      rowOf(r0).includes("Received") && rowOf(r0).includes("We have it and will look at it."),
    );
    assert.ok(rowOf(r1).includes("Received"));
    assert.ok(
      rowOf(r2).includes("Accepted") &&
        rowOf(r2).includes("Thanks, it's a real problem and it's on our list."),
    );
    assert.ok(
      rowOf(r3).includes("Fixed, please try again") &&
        rowOf(r3).includes("We think this is fixed. Please try it again."),
    );
    assert.ok(
      rowOf(r4).includes("Not a bug") && rowOf(r4).includes("It <b>works</b> as designed."),
    );
    // the board's own words never reach her: no item id, no bug id
    assert.ok(!/I-R-|B150[12]/.test(html));
  });
});

// ── the rendered pages carry the SA-C words ─────────────────────────────────────────────────────
test("words: the pages over HTTP carry every label; the report page has the receipt and refusals", async () => {
  await withServer({}, async (h) => {
    const login_ = decode((await h.req({ path: "/report/login" })).body);
    for (const w of ["Tester sign-in", "Name", "Password", "Sign in"])
      assert.ok(login_.includes(w), w);
    const form_ = decode((await h.req({ path: "/report", headers: tcookie("tester-1") })).body);
    for (const w of [
      "Report a problem",
      "Tell us what went wrong. A screenshot helps.",
      "Short title",
      "What were you doing?",
      "What happened?",
      "What did you expect to happen?",
      "Page address",
      "Paste the address from the browser bar",
      "Signed in as",
      "On a",
      "How bad is it?",
      "Add a screenshot",
      "PNG, JPG or WebP, up to 5 MB each.",
      "Send report",
      "Thanks. Your report is in: ",
      "You can follow it under ",
      "Your session ended. Sign in again; what you typed is kept on this page.",
    ])
      assert.ok(form_.includes(w), w);
  });
});

// ── start-up rules ──────────────────────────────────────────────────────────────────────────────
test("volume rule: testers without RF_INTAKE_DIR refuse to start, with one clear line and no secret", async () => {
  const { main, StartupError } = await import("../server.mjs");
  const home = mkdtempSync(join(tmpdir(), "intake-home-"));
  await assert.rejects(
    () => main(["--port=0"], { OPS_TESTERS_JSON: JSON.stringify([T1]), RF_OPS_HOME: home }),
    (e) =>
      e instanceof StartupError &&
      /RF_INTAKE_DIR/.test(e.message) &&
      !e.message.includes(T1.passwordHash),
  );
});

// ── F1 over HTTP: the inbox byte cap ────────────────────────────────────────────────────────────
test("F1: an upload and a report past the byte cap are 507 with the inbox-full line; nothing stored", async () => {
  await withServer({ maxBytes: 1200 }, async (h) => {
    const big = Buffer.concat([PNG, Buffer.alloc(2000)]);
    const up = await upload(h, "tester-1", big);
    assert.equal(up.status, 507);
    assert.equal(JSON.parse(up.body).code, "inbox-full");
    assert.equal(
      JSON.parse(up.body).message,
      "We can't take new reports right now. Try again later.",
    );
    assert.deepEqual(filesOnDisk(h.dir), []);
    let last = null;
    for (let i = 0; i < 10; i++) {
      last = await postReport(h, "tester-1", { title: `r${i}` });
      if (last.status !== 201) break;
    }
    assert.equal(last.status, 507);
    assert.equal(JSON.parse(last.body).code, "inbox-full");
    assert.ok(reportsOnDisk(h.dir).length >= 1);
  });
});

// ── item 6: a name that is being guessed stays blocked, whatever the client does elsewhere ──────
test("sign-in: a success for one name never clears failures aimed at another name", async () => {
  await withServer({}, async (h) => {
    // nine wrong guesses at tester-2, then one right sign-in as tester-1 (the client's own bucket
    // resets), and again: the guessed name still fills up
    for (let cycle = 0; cycle < 3; cycle++) {
      for (let i = 0; i < 9; i++) {
        await login(h, { name: "tester-2", password: "wrong password" });
      }
      const mine = await login(h, { name: "tester-1", password: T1_PW });
      assert.equal(mine.headers.location, "/report", `tester-1 still signs in, cycle ${cycle}`);
    }
    const right = await login(h, { name: "tester-2", password: T2_PW });
    assert.equal(right.status, 303);
    assert.equal(
      right.headers.location,
      "/report/login?e=2",
      "tester-2 is blocked, even with the right password",
    );
    assert.ok(!right.headers["set-cookie"]);
    // the name check is not case-sensitive
    const upper = await login(h, { name: "TESTER-2", password: T2_PW });
    assert.equal(upper.headers.location, "/report/login?e=2");
    // another name and the same client are untouched
    assert.equal(
      (await login(h, { name: "tester-1", password: T1_PW })).headers.location,
      "/report",
    );
  });
});

test("sign-in: guesses at an unknown name are counted per name too", async () => {
  await withServer({}, async (h) => {
    for (let cycle = 0; cycle < 2; cycle++) {
      for (let i = 0; i < 6; i++) await login(h, { name: "ghost", password: "wrong password" });
      assert.equal(
        (await login(h, { name: "tester-1", password: T1_PW })).headers.location,
        "/report",
      );
    }
    assert.equal(
      (await login(h, { name: "ghost", password: "wrong password" })).headers.location,
      "/report/login?e=2",
    );
  });
});
