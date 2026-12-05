import { existsSync, readFileSync, readdirSync, statSync } from "fs";
import { join, relative } from "path";

/**
 * B1660 PR-1 (lead rule 1, the narrow slice; the general refusal-to-action map is PR-3): a credit memo that came from a
 * return is never shown the bare "Change it from the return instead" refusal with no way to do it. Every screen that
 * renders a credit-note refusal by code (`refusalCopy(`) shows the CREDIT_NOTE_RETURN_BACKED case through
 * `ReturnBackedNotice`, which carries the real exit ("Undo this return"). Before B1660, 2 files rendered it bare.
 */
const root = join(__dirname, "..");
const NOTICE = "app/(dashboard)/credit-notes/[id]/_components/ReturnBackedNotice.tsx";

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (/\.tsx?$/.test(name) && !/\.(test|spec)\.tsx?$/.test(name)) out.push(p);
  }
  return out;
}

describe("CREDIT_NOTE_RETURN_BACKED copy is rendered only through ReturnBackedNotice (B1660)", () => {
  it("CREDIT_NOTE_RETURN_BACKED copy is rendered only through ReturnBackedNotice", () => {
    expect(existsSync(join(root, NOTICE))).toBe(true);
    const bare = ["app", "components", "lib"]
      .flatMap((d) => sources(join(root, d)))
      .filter((p) => {
        const text = readFileSync(p, "utf8");
        // A call of the credit-note refusal copy (not a local function of the same name).
        const renders =
          /from\s+["']@\/lib\/credit-note-error-copy["']/.test(text) &&
          /\brefusalCopy\(/.test(text);
        return renders && !/\bReturnBackedNotice\b/.test(text);
      })
      .map((p) => relative(root, p).split("\\").join("/"));
    expect(bare).toEqual([]);
  });
});
