import fs from "node:fs";
import path from "node:path";
import { EDIT_LINE_GRID, lineRowGrid } from "./row-grid";

// W-1887: at 1024 with the sidebar open the lines card was ~393 px and the sale template's fixed tracks
// were 394 px, so the bare 1fr product track collapsed to 0. jsdom cannot lay out, so this pins the
// template floor and models the card width the pages give it (sidebar lg:w-60 / lg:w-16, p-6 main, p-6
// Card, gap-5 split that starts at xl); the real-Chromium measurement is in the PR.
const FLOOR = 140;
// W-1870 PR-10: a New sale row has room, so its product track floor is wider (names no longer ellipsize at 1280).
const floorOf = (name: string) => (name.startsWith("sale") ? 180 : FLOOR);
const SCROLLBAR = 15;
// The header carries px-1 (8 px) that the rows do not, so its tracks are 8 px narrower than the row's.
const HEADER_PAD = 8;
const lastTracks = (cls: string) =>
  /grid-cols-\[([^\]]+)\](?!.*grid-cols-\[)/.exec(cls)![1].split("_") as string[];
const firstTracks = (cls: string) => /grid-cols-\[([^\]]+)\]/.exec(cls)![1].split("_") as string[];
const gapPx = (cls: string) => {
  const g = /gap-x-(\d)/.exec(cls);
  if (g) return Number(g[1]) * 4;
  return cls.includes("md:gap-1.5") ? 6 : 8;
};
const needed = (cols: string[], cls: string) =>
  cols.slice(1).reduce((n, c) => n + parseInt(c, 10), 0) + gapPx(cls) * (cols.length - 1);
/** Inner width of the Line items card at a viewport width. */
const cardInner = (vw: number, sidebarOpen: boolean, cols = 5) => {
  const sidebar = vw >= 1024 ? (sidebarOpen ? 240 : 64) : 0;
  // Windows Chrome shows a 15 px classic scrollbar inside <main>, which the content loses.
  const content = vw - SCROLLBAR - sidebar - 48;
  const col = vw >= 1280 ? ((content - (cols - 1) * 20) / cols) * 3 + 2 * 20 : content;
  return col - 48;
};
/** The track list that applies at a width: the Avg. cost template only from 2xl (1536). */
const tracksAt = (cls: string, vw: number) => (vw >= 1536 ? lastTracks(cls) : firstTracks(cls));

const TEMPLATES: Array<[string, string]> = [
  ["sale", lineRowGrid(true, false)],
  ["sale + avg cost", lineRowGrid(true, true)],
  ["other charge", lineRowGrid(false, false)],
  ["other charge + avg cost", lineRowGrid(false, true)],
  ["edit", EDIT_LINE_GRID],
];

describe("W-1887 line grid keeps the product column readable", () => {
  it.each(TEMPLATES)("%s: every product track has a real floor (140; a sale row 180)", (n, cls) => {
    expect(firstTracks(cls)[0]).toBe(`minmax(${floorOf(n)}px,1fr)`);
    expect(lastTracks(cls)[0]).toBe(`minmax(${floorOf(n)}px,1fr)`);
  });

  it("the Avg. cost column exists only from 2xl", () => {
    expect(lineRowGrid(true, true)).toContain("2xl:grid-cols-[");
    expect(firstTracks(lineRowGrid(true, true))).toHaveLength(5);
    expect(lastTracks(lineRowGrid(true, true))).toHaveLength(6);
    expect(lineRowGrid(true, false)).not.toContain("2xl:");
  });

  const widths = [768, 1024, 1280, 1440, 1536, 1920];
  it.each(
    TEMPLATES.flatMap(([n, c]) =>
      widths.flatMap((w) => [
        [n, c, w, true],
        [n, c, w, false],
      ]),
    ),
  )(
    "%s at %i px (sidebar open: %s): row AND header keep the product floor, no overflow",
    (_n, cls, vw, open) => {
      const inner = cardInner(vw as number, open as boolean, _n === "edit" ? 4 : 5);
      const need = needed(tracksAt(cls as string, vw as number), cls as string);
      expect(inner - need).toBeGreaterThanOrEqual(floorOf(_n as string)); // the row
      expect(inner - HEADER_PAD - need).toBeGreaterThanOrEqual(floorOf(_n as string)); // the header
    },
  );

  it("both pages split into columns from xl, never at lg", () => {
    const here = path.dirname(__filename);
    for (const [rel, cols] of [
      ["page.tsx", 5],
      ["../[id]/edit/page.tsx", 4],
    ] as const) {
      const src = fs.readFileSync(path.join(here, rel), "utf8");
      expect(src).toContain(`xl:grid-cols-${cols}`);
      expect(src).toContain("xl:col-span-3");
      expect(src).not.toMatch(/lg:grid-cols-[45]|lg:col-span-[123]/);
    }
    expect(fs.readFileSync(path.join(here, "../[id]/edit/page.tsx"), "utf8")).toContain(
      "EDIT_LINE_GRID",
    );
  });
});
