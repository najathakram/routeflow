import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { begin, end, runTag, RESTRICTED_KEY, DRAFTS_PAGE } from "./harness-state.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MAP = JSON.parse(readFileSync(path.join(HERE, "seed-map.json"), "utf8"));
const cfg = { api: "http://localhost:3000", slug: "e2e-routeflow", user: "u", pass: "p" };
const dir = () => mkdtempSync(path.join(os.tmpdir(), "beta-hs-"));
const keyRows = [{ name: "r", path: `/products/{seed.${RESTRICTED_KEY}}` }];
const plainRows = [{ name: "r", path: "/dashboard" }];

/** An in-memory API: drafts, restriction rules, and a call log. `failDelete` makes DELETE /drafts answer 500. */
function fakeApi({ drafts = [], rules = [], failDelete = false } = {}) {
  const calls = [];
  let next = 100;
  const fetchFn = async (url, init = {}) => {
    const u = new URL(url);
    const p = u.pathname.replace("/api/v1", "");
    const method = init.method ?? "GET";
    calls.push({
      method,
      p,
      search: u.search,
      body: init.body ? JSON.parse(init.body) : undefined,
    });
    const ok = (b) => ({
      ok: true,
      status: 200,
      json: async () => b,
      text: async () => JSON.stringify(b ?? ""),
    });
    if (p === "/auth/login") return ok({ accessToken: "tok" });
    if (p === "/products") return ok({ data: [{ id: "prod-r", sku: "E2E-FIX-RESTRICTED" }] });
    if (p === "/drafts" && method === "GET") return ok(drafts.map((id) => ({ id })));
    if (p.startsWith("/drafts/") && method === "DELETE") {
      if (failDelete) return { ok: false, status: 500, text: async () => "" };
      const id = p.split("/")[2];
      drafts.splice(drafts.indexOf(id), 1);
      return ok(null);
    }
    if (p === "/selling-restrictions" && method === "GET")
      return ok(rules.filter((r) => !r.lifted));
    if (p === "/selling-restrictions" && method === "POST") {
      const r = {
        id: `rule-${next++}`,
        productId: init.body && JSON.parse(init.body).productId,
        reason: JSON.parse(init.body).reason,
      };
      rules.push(r);
      return ok(r);
    }
    const lift = /^\/selling-restrictions\/([^/]+)\/lift$/.exec(p);
    if (lift && method === "POST") {
      rules.find((r) => r.id === lift[1]).lifted = true;
      return ok({});
    }
    return { ok: false, status: 404, text: async () => "" };
  };
  return { fetchFn, calls, drafts, rules };
}

test("runTag names the PR and the head's first 10 chars", () => {
  assert.equal(runTag("5200", "0123456789abcdef"), "beta-5200-0123456789");
});

test("end discards the drafts the run created, and keeps the ones that were already there", async () => {
  const api = fakeApi({ drafts: ["old-1", "old-2"] });
  const out = dir();
  await begin(
    { cfg, tag: "beta-1-aaaaaaaaaa", rows: plainRows, map: MAP, outDir: out },
    api.fetchFn,
  );
  api.drafts.push("new-1", "new-2");
  const r = await end({ cfg, outDir: out }, api.fetchFn);
  assert.deepEqual(r.discarded, ["new-1", "new-2"]);
  assert.deepEqual(api.drafts, ["old-1", "old-2"]);
  assert.deepEqual(
    api.calls.filter((c) => c.method === "DELETE").map((c) => c.p),
    ["/drafts/new-1", "/drafts/new-2"],
  );
});

test("a row set without the restricted key never touches selling restrictions", async () => {
  const api = fakeApi();
  const out = dir();
  await begin(
    { cfg, tag: "beta-1-aaaaaaaaaa", rows: plainRows, map: MAP, outDir: out },
    api.fetchFn,
  );
  await end({ cfg, outDir: out }, api.fetchFn);
  assert.equal(api.calls.filter((c) => c.p.startsWith("/selling-restrictions")).length, 0);
});

test("the restricted key puts one tagged federal rule on the fixture product; end lifts only that one", async () => {
  const other = { id: "rule-other", productId: "prod-r", reason: "a real rule" };
  const api = fakeApi({ rules: [other] });
  const out = dir();
  const tag = "beta-7-bbbbbbbbbb";
  await begin({ cfg, tag, rows: keyRows, map: MAP, outDir: out }, api.fetchFn);
  const made = api.calls.find((c) => c.method === "POST" && c.p === "/selling-restrictions");
  assert.deepEqual(made.body, {
    productId: "prod-r",
    jurisdiction: "FEDERAL",
    reason: `beta-seed ${tag}`,
  });
  const r = await end({ cfg, outDir: out }, api.fetchFn);
  assert.equal(r.lifted.length, 1);
  assert.equal(other.lifted, undefined, "a rule this run did not make is never lifted");
  assert.equal(api.rules.find((x) => x.reason === `beta-seed ${tag}`).lifted, true);
});

test("begin lifts a beta-seed rule a killed run left behind, before making its own", async () => {
  const stale = { id: "rule-stale", productId: "prod-r", reason: "beta-seed beta-3-cccccccccc" };
  const api = fakeApi({ rules: [stale] });
  await begin(
    { cfg, tag: "beta-9-dddddddddd", rows: keyRows, map: MAP, outDir: dir() },
    api.fetchFn,
  );
  assert.equal(stale.lifted, true);
  assert.equal(api.rules.filter((r) => !r.lifted).length, 1);
});

test("a failed draft delete still lifts the rule, and the failure is rethrown", async () => {
  const api = fakeApi({ failDelete: true });
  const out = dir();
  await begin({ cfg, tag: "beta-2-eeeeeeeeee", rows: keyRows, map: MAP, outDir: out }, api.fetchFn);
  api.drafts.push("new-1");
  await assert.rejects(
    end({ cfg, outDir: out }, api.fetchFn),
    /DELETE \/drafts\/new-1 answered 500/,
  );
  assert.equal(api.rules[0].lifted, true);
});

test("end without a begin record does nothing and calls nothing", async () => {
  const api = fakeApi({ drafts: ["x"] });
  const r = await end({ cfg, outDir: dir() }, api.fetchFn);
  assert.deepEqual(r, { discarded: [], lifted: [] });
  assert.equal(api.calls.length, 0);
});

test("begin refuses when the drafts list is a full page, before writing a record or changing anything", async () => {
  const full = Array.from({ length: DRAFTS_PAGE }, (_, i) => `old-${i}`);
  const api = fakeApi({ drafts: [...full] });
  const outDir = dir();
  await assert.rejects(
    begin({ cfg, tag: "t", rows: keyRows, map: MAP, outDir }, api.fetchFn),
    /already has 50 parked drafts/,
  );
  assert.equal(existsSync(path.join(outDir, "harness-state.json")), false);
  assert.deepEqual(
    api.calls.filter((c) => c.method !== "GET" && c.p !== "/auth/login"),
    [],
  );
  assert.deepEqual(api.drafts, full);
});

test("a tenant that is not an approved test tenant is refused before any request", async () => {
  const api = fakeApi();
  await assert.rejects(
    begin(
      { cfg: { ...cfg, slug: "acme-live" }, tag: "t", rows: plainRows, map: MAP, outDir: dir() },
      api.fetchFn,
    ),
    /not an approved test tenant/,
  );
  assert.equal(api.calls.length, 0);
});

test("a non-local API host is refused before any request", async () => {
  const api = fakeApi();
  await assert.rejects(
    begin(
      {
        cfg: { ...cfg, api: "https://api.example.com" },
        tag: "t",
        rows: plainRows,
        map: MAP,
        outDir: dir(),
      },
      api.fetchFn,
    ),
    /not localhost/,
  );
  assert.equal(api.calls.length, 0);
});

test("end refuses a record written for another tenant", async () => {
  const api = fakeApi();
  const out = dir();
  await begin({ cfg, tag: "t", rows: plainRows, map: MAP, outDir: out }, api.fetchFn);
  await assert.rejects(
    end({ cfg: { ...cfg, slug: "test" }, outDir: out }, api.fetchFn),
    /not the run's/,
  );
});

test("the restricted key is a real seed-map entry and the e2e seed creates that product", () => {
  assert.equal(MAP[RESTRICTED_KEY].field, "sku");
  const seed = readFileSync(path.join(HERE, "../../apps/api/scripts/e2e-seed.js"), "utf8");
  assert.ok(seed.includes(`"${MAP[RESTRICTED_KEY].search}"`));
});

test("run-next brackets the capture with begin and end, and ends before local:down", () => {
  const src = readFileSync(path.join(HERE, "run-next.mjs"), "utf8");
  assert.ok(src.includes("scripts/beta/harness-state.mjs"));
  assert.ok(src.includes('"begin"'), "begin is wired");
  const endAt = src.indexOf('"end"');
  assert.ok(endAt > 0, "end is wired");
  assert.ok(endAt < src.indexOf('["run", "local:down"]'), "end runs while the API is still up");
});
