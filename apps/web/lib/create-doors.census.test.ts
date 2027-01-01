import * as fs from "fs";
import * as path from "path";

/**
 * W-3715: every web call to a server door that takes a one-time key sends one, so a second press can't save twice. A
 * door still open stands below by name. Red when a new call sends no key, and when a door below is cured or gone.
 */
const WEB = path.resolve(__dirname, "..");
const API = path.resolve(__dirname, "../../api/src");

const OPEN = [
  // PR 2
  "lib/api/credit-notes.ts credit-notes", // its key is optional, and CreditNotePicker gives none
  "lib/api/credit-notes.ts credit-notes/:/apply",
  "lib/api/estimates.ts estimates",
  "lib/api/finance.ts bookkeeping/expenses/bulk",
  "lib/api/inventory.ts inventory/purchase-orders",
  "lib/api/invoices.ts credit-notes/:/apply",
  "lib/api/invoices.ts recurring-invoices",
  // PR 3
  "lib/api/bookkeeping.ts bookkeeping/transactions/:/payments",
];
/** The key in the call itself, by postWithKey, by the stock windows' `header(body)` or by sendWithPaymentKey's `config`. */
const KEYED = /Idempotency-Key|postWithKey|\bheader\(|\.\.\.config\b/;
/** Doors the server takes no header for: one key a row in the body, and a route that gets its key in PR 3. */
const NO_HEADER = {
  "bookkeeping/expenses/bulk": /rowKey/,
  "bookkeeping/transactions/:/payments": KEYED,
};

const files = (dir: string, want: RegExp): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : files(p, want);
    return want.test(e.name) && !/\.(test|spec)\./.test(e.name) ? [p] : [];
  });
const shape = (url: string) =>
  url
    .replace(/\$\{[^}]*\}|:\w+/g, ":")
    .split("?")[0]
    .replace(/^\/|\/$/g, "");

/** The routes of a controller that read the Idempotency-Key header. */
function keyedRoutes(code: string): string[] {
  const base = /@Controller\(\s*"([^"]*)"/.exec(code)?.[1] ?? "";
  return code
    .split(/^ {2}@(?=(?:Post|Get|Patch|Put|Delete)\()/m)
    .filter((p) => p.startsWith("Post(") && /@Headers\(\s*"idempotency-key"\s*\)/i.test(p))
    .map((p) => shape(`${base}/${/^Post\(\s*(?:"([^"]*)")?/.exec(p)?.[1] ?? ""}`));
}

const CALL = /\b(post|postWithKey)\s*(?:<[^()]*?>+)?\(\s*(?:"([^"]*)"|`([^`]*)`)/g;
/** The web calls to `doors` that send no key. */
function keyless(file: string, code: string, doors: Set<string>): string[] {
  return [...code.matchAll(CALL)].flatMap((m) => {
    const door = shape(m[2] ?? m[3]);
    if (!doors.has(door)) return [];
    const call = code.slice(m.index, code.indexOf(";", m.index));
    const key = NO_HEADER[door as keyof typeof NO_HEADER] ?? KEYED;
    return key.test(call) ? [] : [`${file} ${door}`];
  });
}

const routes = files(API, /\.controller\.ts$/).flatMap((f) =>
  keyedRoutes(fs.readFileSync(f, "utf8")),
);
const DOORS = new Set([...routes, ...Object.keys(NO_HEADER)]);

describe("W-3715: every web create door sends a one-time key, or is named as open", () => {
  it("no door is open but the named ones, and no named one is cured", () => {
    const found = ["app", "components", "lib"].flatMap((dir) =>
      files(path.join(WEB, dir), /\.tsx?$/).flatMap((f) =>
        keyless(path.relative(WEB, f).replace(/\\/g, "/"), fs.readFileSync(f, "utf8"), DOORS),
      ),
    );
    expect(found.sort()).toEqual([...OPEN].sort());
  });

  it("the scan sees a call with no key, and one that has it", () => {
    const code = `
      apiClient.post<A>(\`/invoices/\${id}/duplicate\`, body).then((r) => r.data);
      postWithKey(\`/invoices/\${id}/duplicate\`, body, keys);
      apiClient.post("/invoices", dto, { headers: { "Idempotency-Key": key } });
      apiClient.post(\`/invoices/\${id}/payments\`, data, { ...config });
      apiClient.post("/inventory/movements/purchase", data, header(data));
      apiClient.post("/invoices/preview", dto);`;
    expect(keyless("x.ts", code, DOORS)).toEqual(["x.ts invoices/:/duplicate"]);
    expect(routes.length).toBeGreaterThan(30);
  });
});
