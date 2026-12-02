/**
 * b355: the refresh cookie has one reader. Every read of a request's Cookie header in the API lives in
 * refresh-credential.ts, so every route applies the same carrier order (body first, cookie only as a
 * same-account stand-in).
 */
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";

const SRC = join(__dirname, "..");
const COOKIE_READ = new RegExp(
  [
    /headers\??\.\s*cookie\b/, // req.headers.cookie
    /headers\??\.?\[\s*["']cookie["']\s*\]/, // req.headers["cookie"]
    /\.cookies\??\.?[[\w]/, // cookie-parser's req.cookies.x
    /\b(?:get|header|getHeader)\(\s*["']cookie["']/, // req.get("cookie")
    /\{[^}]*\bcookie\b[^}]*\}\s*=\s*[\w.?]*headers/, // const { cookie } = req.headers
  ]
    .map((r) => r.source)
    .join("|"),
  "i",
);

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...sourceFiles(p));
    else if (name.endsWith(".ts") && !name.endsWith(".spec.ts")) out.push(p);
  }
  return out;
}

describe("refresh cookie readers (b355)", () => {
  it("T9: the refresh cookie has one reader", () => {
    const readers = sourceFiles(SRC)
      .filter((f) => COOKIE_READ.test(readFileSync(f, "utf8")))
      .map((f) => relative(SRC, f).replace(/\\/g, "/"));

    expect(readers).toEqual(["auth/refresh-credential.ts"]);
  });
});
