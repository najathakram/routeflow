import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { pathToFileURL } from "url";

/**
 * B1659 owner report (R-6, R-7 and the verdict table): `apps/api/scripts/report-out-of-step-detail.mjs` is read-only.
 * Spawned, never imported into Jest (it is ESM). `--apply` exits 2 before connecting; a non-loopback host needs
 * `--target-host`; the run opens BEGIN TRANSACTION READ ONLY, sends SELECT / SHOW only and ends with ROLLBACK; the
 * judgement is the package predicate; money comes from the pricing helpers, never `qty * unitPrice` by hand; and the
 * output goes only under a `local-assets` folder.
 */
const API_DIR = path.resolve(__dirname, "../..");
const SCRIPT = path.resolve(API_DIR, "scripts/report-out-of-step-detail.mjs");
const HREF = pathToFileURL(SCRIPT).href;
const SOURCE = fs.existsSync(SCRIPT) ? fs.readFileSync(SCRIPT, "utf8") : "";
const CODE_ONLY = SOURCE.split("\n")
  .filter((l) => !l.trim().startsWith("//"))
  .join("\n");

// "No second pairing body": the script must import the rule, never define it. The pins are proven live below.
const PAIR_BODY = [
  /\bfunction\s+(pairOf|candidatesOf|samePack)\b/,
  /\bconst\s+(pairOf|candidatesOf|samePack)\s*=/,
];
const hasSecondPairingBody = (src: string): boolean => PAIR_BODY.some((re) => re.test(src));

function run(body: string): any {
  const code = `import * as m from "${HREF}";\n${body}`;
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    encoding: "utf8",
    cwd: API_DIR,
  });
  if (res.status !== 0) throw new Error(res.stderr || `exit ${res.status}`);
  return JSON.parse(res.stdout);
}

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "rf-b1659rpt-"));
const ORDERS = path.join(scratch, "finder.json");
fs.writeFileSync(ORDERS, JSON.stringify({ list: [] }));
const OUT = path.join(scratch, "local-assets", "out");

afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

describe("B1659 owner report: the script is read-only (R-6, R-7)", () => {
  it("R-6: with --apply it exits 2 before connecting", () => {
    const res = spawnSync(process.execPath, [SCRIPT, "--apply"], {
      encoding: "utf8",
      cwd: API_DIR,
      env: { ...process.env, REPORT_DATABASE_URL: "postgresql://x:y@127.0.0.1:1/none" },
    });
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("read-only: there is no --apply");
    expect(res.stderr).not.toContain("DB host");
  });

  it("R-6: a non-loopback host without --target-host is refused before connecting", () => {
    const res = spawnSync(process.execPath, [SCRIPT, `--orders-from=${ORDERS}`, `--out=${OUT}`], {
      encoding: "utf8",
      cwd: API_DIR,
      env: { ...process.env, REPORT_DATABASE_URL: "postgresql://x:y@db.example.invalid:5432/prod" },
    });
    expect(res.status).toBe(64);
    expect(res.stderr).toContain("--target-host=<host> is required");
    expect(fs.existsSync(OUT)).toBe(false);
  });

  it("R-6: a wrong --target-host is refused too", () => {
    const res = spawnSync(
      process.execPath,
      [SCRIPT, `--orders-from=${ORDERS}`, `--out=${OUT}`, "--target-host=other.example.invalid"],
      {
        encoding: "utf8",
        cwd: API_DIR,
        env: {
          ...process.env,
          REPORT_DATABASE_URL: "postgresql://x:y@db.example.invalid:5432/prod",
        },
      },
    );
    expect(res.status).toBe(65);
  });

  it("refuses unknown, repeated, missing or out-of-bounds arguments", () => {
    const out = run(`const ok = (a) => m.checkArgs(a).ok;
console.log(JSON.stringify({
  unknown: ok(["--fix"]),
  noOrders: ok(["--out=/x/local-assets/y"]),
  noOut: ok(["--orders-from=/x/f.json"]),
  badTenant: ok(["--orders-from=f.json", "--out=local-assets/y", "--tenant=acme"]),
  twice: ok(["--orders-from=f.json", "--orders-from=g.json", "--out=local-assets/y"]),
  notLocalAssets: ok(["--orders-from=f.json", "--out=docs/reports"]),
  good: ok(["--orders-from=f.json", "--out=local-assets/reports/x", "--tenant=123e4567-e89b-42d3-a456-426614174000", "--web-base=https://app.example.test"]),
  badWeb: ok(["--orders-from=f.json", "--out=local-assets/y", "--web-base=ftp://x"]),
  testFlag: ok(["--orders-from=f.json", "--out=local-assets/y", "--include-test-tenants"]),
  testFlagTwice: ok(["--orders-from=f.json", "--out=local-assets/y", "--include-test-tenants", "--include-test-tenants"]),
  testFlagValue: ok(["--orders-from=f.json", "--out=local-assets/y", "--include-test-tenants=1"]),
}));`);
    expect(out).toEqual({
      unknown: false,
      noOrders: false,
      noOut: false,
      badTenant: false,
      twice: false,
      notLocalAssets: false,
      good: true,
      badWeb: false,
      testFlag: true,
      testFlagTwice: false,
      testFlagValue: false,
    });
  });

  it("the run opens BEGIN TRANSACTION READ ONLY, reads only, and rolls back", () => {
    const out = run(`const sent = [];
const client = { query: async (sql) => {
  sent.push(sql.trim().split(/\\s+/).slice(0, 4).join(" "));
  if (/^SHOW transaction_read_only/.test(sql)) return { rows: [{ transaction_read_only: "on" }] };
  return { rows: [] };
} };
await m.withReadOnly(client, async () => { await client.query("SELECT 1"); });
console.log(JSON.stringify(sent));`);
    expect(out[0]).toBe("SET default_transaction_read_only = on");
    expect(out[1]).toBe("BEGIN TRANSACTION READ ONLY");
    expect(out[out.length - 1]).toBe("ROLLBACK");
    for (const s of out.slice(2, -1)) expect(s).toMatch(/^(SELECT|SHOW)\b/);
  });

  it("a transaction that does not read READ ONLY stops with exit code 2 and still rolls back", () => {
    const out = run(`const sent = [];
const client = { query: async (sql) => {
  sent.push(sql.trim().split(/\\s+/).slice(0, 2).join(" "));
  if (/^SHOW transaction_read_only/.test(sql)) return { rows: [{ transaction_read_only: "off" }] };
  return { rows: [] };
} };
let code = null, ran = false;
await m.withReadOnly(client, async () => { ran = true; }).catch((e) => (code = e.exitCode));
console.log(JSON.stringify({ code, ran, last: sent[sent.length - 1] }));`);
    expect(out).toEqual({ code: 2, ran: false, last: "ROLLBACK" });
  });

  it("R-7: the script contains no write and judges with the package predicate and helpers", () => {
    expect(SOURCE.length).toBeGreaterThan(0);
    expect(CODE_ONLY).toContain('require("@routeflow/pricing")');
    expect(CODE_ONLY).toContain("orderInvoiceMismatch");
    expect(CODE_ONLY).toContain("computeLineSubtotal");
    expect(CODE_ONLY).toContain("normalizeBoxesPieces");
    expect(CODE_ONLY).toContain("roundMoney");
    expect(CODE_ONLY).toContain("withReadOnly");
    // One pairing rule: the script imports it from the package and defines no second body.
    expect(CODE_ONLY).toContain("pairOf");
    expect(CODE_ONLY).toContain("candidatesOf");
    expect(hasSecondPairingBody(CODE_ONLY)).toBe(false);
    expect(CODE_ONLY).not.toMatch(/\b(INSERT|UPDATE|DELETE|UPSERT|TRUNCATE|ALTER|DROP|GRANT)\b/);
    expect(CODE_ONLY).not.toMatch(
      /PrismaClient|\$executeRaw|\$queryRaw|\.create\(|\.update\(|\.delete\(/,
    );
    // No hand-typed line money: a boxed line is priced by the package.
    expect(CODE_ONLY).not.toMatch(/\bqty\s*\*\s*(unitPrice|price)\b/i);
    expect(CODE_ONLY).not.toMatch(/\b(unitPrice|price)\s*\*\s*qty\b/i);
  });

  it("R-7: the no-second-pairing-body pin fires on a planted body (and not on the real import)", () => {
    expect(hasSecondPairingBody("function pairOf(it, order, live) { return null; }")).toBe(true);
    expect(hasSecondPairingBody("async function candidatesOf(it) {}")).toBe(true);
    expect(hasSecondPairingBody("const samePack = (a, b) => a === b;")).toBe(true);
    expect(hasSecondPairingBody("const pairOf=()=>null")).toBe(true);
    expect(hasSecondPairingBody("const hit = pairOf(facts, forPair, liveIds);")).toBe(false);
    // The real script, with a body planted into a copy of it, is caught too.
    expect(hasSecondPairingBody(CODE_ONLY + "\nfunction pairOf() {}")).toBe(true);
  });

  it("R-7: no client identifier is in the script", () => {
    expect(SOURCE.length).toBeGreaterThan(0);
    expect(SOURCE).not.toMatch(/@[a-z0-9-]+\.(com|net|org|info)\b/i);
    expect(SOURCE).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  });
});

describe("B1659 owner report: what an order is due, and when money may be named (R-1647, D-7)", () => {
  // The script keeps ONE read of the legacy column: the line SELECT, so the line object carries it into the house function.
  const columnLines = (src: string): string[] =>
    src.split("\n").filter((l) => /\bdeliveredQty\b/.test(l));
  const readsColumnOutsideTheFunction = (src: string): boolean =>
    /\.deliveredQty\b/.test(src) ||
    columnLines(src).some((l) => !/oi\."deliveredQty"/.test(l)) ||
    columnLines(src).length !== 1;

  it("D-7: the due basis is the house function, imported from the compiled api, not copied", () => {
    expect(CODE_ONLY).toContain("basisFromRows");
    expect(CODE_ONLY).toContain("deliveredQtyFromBasis");
    expect(CODE_ONLY).toContain("dist/invoices/delivered-basis-by-line.js");
    expect(/\bfunction\s+(basisFromRows|deliveredQtyFromBasis)\b/.test(CODE_ONLY)).toBe(false);
    expect(/\bconst\s+(basisFromRows|deliveredQtyFromBasis)\s*=/.test(CODE_ONLY)).toBe(false);
  });

  it("D-7: the legacy deliveredQty column is read nowhere except as the house function's input", () => {
    expect(readsColumnOutsideTheFunction(CODE_ONLY)).toBe(false);
    // The pin fires on a planted read (and on a second mention), so a green run means something.
    expect(readsColumnOutsideTheFunction(CODE_ONLY + "\nconst x = line.deliveredQty;")).toBe(true);
    expect(readsColumnOutsideTheFunction(CODE_ONLY + "\nconst y = { deliveredQty: 1 };")).toBe(
      true,
    );
  });

  it("D-7: 'over-billed' is spelled once, and money is named only from the predicate's codes", () => {
    expect(CODE_ONLY.match(/over-billed/gi)).toHaveLength(1);
    expect(CODE_ONLY).toMatch(/const WORDS = \{ over: "over-billed"/);
    // The amounts come from the lines where the predicate raised the code, after the in-memory pairing.
    expect(CODE_ONLY).toMatch(/const overIds = codeIds\("OVER_BILLED"\)/);
    expect(CODE_ONLY).toMatch(/const unbilledIds = codeIds\("DELIVERED_UNBILLED"\)/);
    expect(CODE_ONLY).toMatch(/if \(overIds\.has\(l\.id\)\) \{[^}]*moneyOver = /);
    expect(CODE_ONLY.match(/moneyOver\s*=/g)).toHaveLength(2); // the declaration and the one assignment
    expect(CODE_ONLY).toMatch(/if \(unbilledIds\.has\(l\.id\)[^{]*\{[^}]*moneyUnder = /);
    expect(CODE_ONLY).not.toMatch(/under-billed/i);
  });

  it("D-7: the statuses the sheet prices on delivery records are the sheet's own", () => {
    const src = fs.readFileSync(path.resolve(API_DIR, "src/invoices/update-from-order.ts"), "utf8");
    const pick = (text: string): string[] =>
      [
        ...(/const DELIVERED_BASIS = new Set\(\[([^\]]*)\]\)/.exec(text)?.[1] ?? "").matchAll(
          /"([A-Z_]+)"/g,
        ),
      ]
        .map((m) => m[1])
        .sort();
    expect(pick(src)).toEqual(["DELIVERED", "PARTIALLY_DELIVERED"]);
    expect(pick(CODE_ONLY)).toEqual(pick(src));
  });

  it("test tenants stay out unless the local flag says otherwise, and a short read exits 3", () => {
    expect(CODE_ONLY).toContain("isTestTenant(t.slug) && !includeTestTenants");
    expect(CODE_ONLY).toContain("process.exitCode = 3");
  });
});

describe("B1659 owner report: the verdict is computed (decision table)", () => {
  const v = (args: object) =>
    run(`console.log(JSON.stringify(m.verdictOf(${JSON.stringify(args)})));`);

  it("a gap with nothing to offset it stands", () => {
    expect(
      v({ gap: 60, offsets: 0, ambiguity: [], findings: ["DELIVERED_UNBILLED"] }),
    ).toMatchObject({
      verdict: "MONEY_GAP_STANDS",
      net: 60,
    });
    expect(v({ gap: -10, offsets: 0, ambiguity: [], findings: ["OVER_BILLED"] })).toMatchObject({
      verdict: "MONEY_GAP_STANDS",
      net: 10,
    });
  });

  it("a workaround that covers the gap looks fixed; a smaller one is partly offset with the net", () => {
    expect(
      v({ gap: 60, offsets: 60, ambiguity: [], findings: ["DELIVERED_UNBILLED"] }),
    ).toMatchObject({
      verdict: "LOOKS_FIXED",
      net: 0,
    });
    expect(
      v({ gap: 60, offsets: 25, ambiguity: [], findings: ["DELIVERED_UNBILLED"] }),
    ).toMatchObject({
      verdict: "PARTLY_OFFSET",
      net: 35,
    });
  });

  it("the tolerance is a cent: 0.004 off still looks fixed", () => {
    expect(v({ gap: 60, offsets: 59.996, ambiguity: [], findings: ["x"] })).toMatchObject({
      verdict: "LOOKS_FIXED",
    });
  });

  it("no money gap is bookkeeping only, or in step when nothing is found", () => {
    expect(v({ gap: 0, offsets: 0, ambiguity: [], findings: ["BROKEN_LINK"] }).verdict).toBe(
      "BOOKKEEPING_ONLY",
    );
    expect(v({ gap: 0, offsets: 0, ambiguity: [], findings: [] }).verdict).toBe("IN_STEP_NOW");
  });

  it("an invoice line that cannot be paired is NEEDS A LOOK with no amount, whatever the gap", () => {
    const u = ["invoice INV-1 line pairs to 2 order lines"];
    for (const gap of [0, 60, -10]) {
      const r = v({ gap, offsets: 0, ambiguity: [], findings: ["BROKEN_LINK"], unresolved: u });
      expect(r).toMatchObject({ verdict: "NEEDS_A_LOOK", net: null, amountStated: false });
      expect(r.why).toContain("pairs to 2 order lines");
    }
  });

  it("an over-billed line is never netted against another line's under-bill (F2)", () => {
    const both = v({ under: 60, over: 20, offsets: 0, ambiguity: [], findings: ["x"] });
    expect(both).toMatchObject({
      verdict: "MONEY_GAP_STANDS",
      netUnder: 60,
      netOver: 20,
      amountStated: true,
    });
    // a workaround against one direction does not hide the other: with any offset found it is a person's call
    const off = v({ under: 60, over: 20, offsetsUnder: 60, ambiguity: [], findings: ["x"] });
    expect(off.verdict).toBe("NEEDS_A_LOOK");
    expect(off.why).toMatch(/never netted/);
    expect(v({ under: 20, over: 20, offsets: 0, ambiguity: [], findings: ["x"] }).verdict).toBe(
      "MONEY_GAP_STANDS",
    );
  });

  it("ambiguous evidence, or workarounds that exceed the gap, say needs a look and why", () => {
    const a = v({
      gap: 60,
      offsets: 0,
      ambiguity: ["an invoice mentions the order number"],
      findings: ["x"],
    });
    expect(a.verdict).toBe("NEEDS_A_LOOK");
    expect(a.why).toContain("an invoice mentions the order number");
    const b = v({ gap: 60, offsets: 90, ambiguity: [], findings: ["x"] });
    expect(b.verdict).toBe("NEEDS_A_LOOK");
    expect(b.why).toMatch(/more than the gap/);
  });
});
