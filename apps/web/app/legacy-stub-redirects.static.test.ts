/**
 * @jest-environment node
 */
// W-2267 (class of #665): a page.tsx whose whole body is redirect() is prerendered, and a
// prerendered redirect page served from the ISR cache can lose its Location header. The address
// moves to a next.config redirect (evaluated before middleware, always carries Location) and the
// stub is deleted. This pins the eight moved stubs and walks app/ so a ninth cannot come back.
import * as fs from "fs";
import * as path from "path";
import { execFileSync } from "child_process";
import { pathToFileURL } from "url";

const WEB_ROOT = path.resolve(__dirname, "..");
const APP_DIR = path.join(WEB_ROOT, "app");

type Rule = { source: string; destination: string; permanent: boolean; has?: unknown };

function loadRedirects(): Rule[] {
  const configUrl = pathToFileURL(path.join(WEB_ROOT, "next.config.mjs")).href;
  const script =
    `const m = await import(${JSON.stringify(configUrl)});` +
    `process.stdout.write(JSON.stringify(await m.default.redirects()));`;
  return JSON.parse(
    execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: WEB_ROOT,
      encoding: "utf8",
      timeout: 15_000,
    }),
  ) as Rule[];
}

// The unconditional rules only; the host-matched ones are pinned by app-host-redirects.static.test.ts.
const redirects = loadRedirects().filter((r) => !r.has);

const MOVED: Array<[string, string]> = [
  ["/routes/trips", "/deliveries"],
  ["/routes/trips/new", "/deliveries/new"],
  ["/products/create", "/products?action=new"],
  ["/invoices/create", "/invoices/new"],
  ["/finance", "/finance/dashboard"],
  ["/finance/expenses", "/vendor-bills"],
  ["/customers/create", "/customers?action=new"],
  ["/admin/login", "/admin-login"],
];

describe("legacy stub pages are next.config redirects (W-2267)", () => {
  it.each(MOVED)("%s goes to %s, temporarily", (source, destination) => {
    expect(redirects.find((r) => r.source === source)).toEqual({
      source,
      destination,
      permanent: false,
    });
  });

  it("/finance matches exactly /finance, never a sub-route", () => {
    for (const r of redirects.filter((x) => x.source.startsWith("/finance"))) {
      expect(r.source).not.toMatch(/[:*]/);
    }
  });

  it("/finance/expenses keeps the incoming query (no destination query, so Next appends it)", () => {
    const rule = redirects.find((r) => r.source === "/finance/expenses");
    expect(rule?.destination).toBe("/vendor-bills");
    expect(rule?.destination).not.toContain("?");
  });

  // Pages that must stay a redirect() because they decide the target at request time.
  // Empty on purpose: add a path here with its reason, never a bare stub.
  const ALLOWED: Record<string, string> = {};

  function findPages(dir: string, out: string[] = []): string[] {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".next") continue;
        findPages(full, out);
      } else if (entry.name === "page.tsx") out.push(full);
    }
    return out;
  }

  // A bare stub: calls redirect() and renders nothing (no JSX, not a client component).
  function isBareRedirectStub(source: string): boolean {
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    return (
      /\bredirect\(/.test(code) && !/^\s*["']use client["']/m.test(code) && !/<[A-Za-z]/.test(code)
    );
  }

  it("no page.tsx under app/ is a bare redirect()-only stub", () => {
    const pages = findPages(APP_DIR);
    expect(pages.length).toBeGreaterThan(100);
    const offenders = pages
      .filter((f) => isBareRedirectStub(fs.readFileSync(f, "utf8")))
      .map((f) => path.relative(APP_DIR, f).split(path.sep).join("/"))
      .filter((rel) => !(rel in ALLOWED));
    expect(offenders).toEqual([]);
  });
});
