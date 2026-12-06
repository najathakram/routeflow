import * as fs from "fs";
import * as path from "path";

/**
 * A list that searches must tie its page to the search (useUrlPage("page", debouncedSearch)): a bare useUrlPage() next
 * to a useUrlSearch() asks for a NEW search on the OLD page for one render (a false "No ... found" from page 2).
 * The check is per component function: a bare call is fine only in a component that has no search of its own.
 */
const ROOTS = ["app", "components"].map((d) => path.join(__dirname, "..", "..", d));

function* files(dir: string): Generator<string> {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "node_modules" && e.name !== ".next") yield* files(p);
    } else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) yield p;
  }
}

describe("every list that searches ties its page to the search", () => {
  it("no component calls a bare useUrlPage() beside useUrlSearch()", () => {
    const offenders: string[] = [];
    for (const root of ROOTS)
      for (const file of files(root)) {
        const src = fs.readFileSync(file, "utf8");
        if (!src.includes("useUrlSearch(") || !src.includes("useUrlPage(")) continue;
        // one chunk per top-level function component
        const chunks = src.split(/\n(?=(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s)/);
        for (const chunk of chunks)
          if (chunk.includes("useUrlSearch(") && /useUrlPage\(\s*\)/.test(chunk))
            offenders.push(path.relative(path.join(__dirname, "..", ".."), file));
      }
    expect(offenders).toEqual([]);
  });

  it("the census sees the pages it guards", () => {
    const seen = [...ROOTS.flatMap((r) => [...files(r)])].filter((f) =>
      fs.readFileSync(f, "utf8").includes("useUrlSearch("),
    );
    expect(seen.length).toBeGreaterThanOrEqual(8);
  });
});
