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
const KEYED = /Idempotency-Key|postWithKey/;
/** Read by hand: here the key comes in by sendWithPaymentKey's `config` or the stock windows' `header(body)`. */
const HANDED = [
  "lib/api/customers.ts customers/:/advance-payments",
  "lib/api/inventory.ts inventory/movements/purchase",
  "lib/api/inventory.ts inventory/products/:/count",
  "lib/api/invoices.ts invoices/:/payments",
  "lib/api/invoices.ts invoices/payments/record",
];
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
function keyless(file: string, source: string, doors: Set<string>): string[] {
  const code = source
    .replace(/\brequest\(\s*\{([^;]*?)\burl:\s*("[^"]*"|`[^`]*`)/g, "post($2, {$1")
    .replace(/\b(post(?:WithKey)?(?:<[^()]*?>+)?\(\s*)(\w+)(?=\s*[,)])/g, (all, call, name) => {
      const url = new RegExp(`const ${name}(?:: string)? = ("[^"]*"|\`[^\`]*\`)`).exec(source)?.[1];
      return url ? call + url : all; // the address stands in a constant of the same file
    });
  return [...code.matchAll(CALL)].flatMap((m) => {
    const door = shape(m[2] ?? m[3]);
    if (!doors.has(door)) return [];
    const call = code.slice(m.index, code.indexOf(";", m.index));
    const key = NO_HEADER[door as keyof typeof NO_HEADER] ?? KEYED;
    const at = `${file} ${door}`;
    const handed = HANDED.includes(at) && /\bheader\(|\.\.\.config\b/.test(call);
    return handed || key.test(call) ? [] : [at];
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
      apiClient.post("/invoices/preview", dto);
      const URL = "/estimates";
      apiClient.post<A>(URL, dto);
      const typed: string = "/bookkeeping/expenses";
      apiClient.post(typed, dto);
      apiClient.request({ method: "post", url: "/recurring-invoices", data });`;
    expect(keyless("x.ts", code, DOORS)).toEqual([
      "x.ts invoices/:/duplicate",
      "x.ts invoices/:/payments", // `config` and `header(` count only where they were read
      "x.ts inventory/movements/purchase",
      "x.ts estimates", // the address in a constant
      "x.ts bookkeeping/expenses",
      "x.ts recurring-invoices", // the call written as request({...})
    ]);
    expect(keyless("lib/api/invoices.ts", code, DOORS)).not.toContain(
      "lib/api/invoices.ts invoices/:/payments",
    );
    expect(routes.length).toBeGreaterThan(30);
  });
});
