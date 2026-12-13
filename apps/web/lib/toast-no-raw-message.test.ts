import * as fs from "fs";
import * as path from "path";

/**
 * B980 static scan: the GLOBAL toast path (the mutation-error handler and its copy module) never
 * renders the server message or an error's own `.message`. A per-surface onError that does is B980b. The raw-read half moved to
 * the ESLint rule rf/no-raw-server-message (W-1952): mutation-error-toast.ts has no allowlist entry and generic-toast-copy.ts is
 * pinned at its ONE permanent read in raw-message-scan.test.ts.
 */
const LIB = __dirname;
const FILES = ["mutation-error-toast.ts", "generic-toast-copy.ts"];

describe("global toast path never renders the raw message (B980)", () => {
  /** `src` without comments and without the ONE allow-listed lookup (`sentenceForMessage`). */
  const codeOnly = (src: string) =>
    src
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:"'`])\/\/.*$/gm, "$1")
      .replace(/function sentenceForMessage[\s\S]*?\n}\n/, "");

  it.each(FILES)("%s: the word `message` appears nowhere in code outside the one lookup", (f) => {
    const src = fs.readFileSync(path.join(LIB, f), "utf8");
    expect(codeOnly(src).match(/\bmessage\b/g) ?? []).toEqual([]);
  });

  it("the one lookup reads data.message only as a key into the two closed sentence tables", () => {
    const src = fs.readFileSync(path.join(LIB, "generic-toast-copy.ts"), "utf8");
    const fn = src.match(/function sentenceForMessage[\s\S]*?\n}\n/)?.[0] ?? "";
    expect(fn).toContain("KNOWN_SERVER_SENTENCES, message");
    expect(fn).toContain("KNOWN_REFUSAL_SENTENCES, message");
    expect(fn).not.toMatch(/toast|title|description/);
    expect(src).not.toMatch(/title:\s*(?:data|message)/);
  });

  it("mutation-proof: a planted `message` outside the lookup is caught by the codeOnly scan", () => {
    const planted =
      "function ok(){}\nconst m = x.message;\nfunction sentenceForMessage(d){\n  return d.message;\n}\n";
    ("function ok(){}\nconst m = x.message;\nfunction sentenceForMessage(d){ return d.message; }\n");
    expect(codeOnly(planted).match(/\bmessage\b/g)).toHaveLength(1);
  });
});
