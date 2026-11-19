import * as fs from "fs";
import * as path from "path";

/**
 * UXG-R10 C5 PR-4: the run and dispatch split panes stack below md, stops first (a source read, as the settlement-copy
 * pin does: neither page has a render test). From md up the layout is exactly today's.
 */
const run = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
const dispatch = fs.readFileSync(path.join(__dirname, "dispatch", "page.tsx"), "utf8");

/** A width class such as w-[40%] is only allowed with the md: prefix (class pin, UXG-R10 G4). */
function bareWidths(src: string, pct: number): string[] {
  return src.split(/[\s"]+/).filter((t) => t === `w-[${pct}%]`);
}

describe("run detail: panes stack below md, stops first", () => {
  it("the split container is a column below md and a row from md", () => {
    expect(run).toMatch(
      /className="flex flex-1 flex-col overflow-y-auto md:flex-row md:overflow-hidden"/,
    );
  });

  it("the stop pane is full width below md and 40% from md, and comes first", () => {
    expect(run).toMatch(/className="flex w-full shrink-0 flex-col[^"]*md:w-\[40%\]/);
    expect(bareWidths(run, 40)).toHaveLength(0);
    expect(run.indexOf("md:w-[40%]")).toBeLessThan(run.indexOf("<RouteMap"));
  });

  it("the map sits at a fixed phone height and is left as it was from md", () => {
    expect(run).toMatch(/className="h-72 shrink-0 md:contents"/);
  });
});

describe("dispatch: panes stack below md, stops first", () => {
  it("the split container is a column below md and a row from md", () => {
    expect(dispatch).toMatch(
      /className="flex flex-col md:h-\[calc\(100vh-64px-73px\)\] md:flex-row md:overflow-hidden"/,
    );
  });

  it("the stop pane is full width below md and 45% from md", () => {
    expect(dispatch).toMatch(/className="w-full shrink-0[^"]*md:w-\[45%\]/);
    expect(bareWidths(dispatch, 45)).toHaveLength(0);
  });

  it("the manifest follows the stops and keeps its own scroll from md", () => {
    expect(dispatch).toMatch(/className="flex-1 bg-surface-raised p-6 md:overflow-y-auto"/);
  });
});

describe("run detail top bar wraps below md (A54)", () => {
  it("the bar pads 16 px on a phone and 24 px from md", () => {
    expect(run).toMatch(
      /className="shrink-0 border-b border-surface-border bg-white px-4 py-4 md:px-6"/,
    );
  });

  it("the row wraps below md and stays one row from md", () => {
    expect(run).toMatch(/className="flex flex-wrap items-center gap-4 md:flex-nowrap"/);
    expect(run).not.toContain(
      '<div className="flex items-center gap-4">\n          <Link\n            href="/routes"',
    );
  });

  it("the title block takes its own line below md, and the divider and actions wrap", () => {
    expect(run).toMatch(/className="hidden h-4 w-px bg-surface-border md:block"/);
    expect(run).toMatch(/className="flex w-full flex-wrap items-center gap-3 md:w-auto md:flex-1"/);
    expect(run).toMatch(/className="flex shrink-0 flex-wrap items-center gap-2"/);
  });
});
