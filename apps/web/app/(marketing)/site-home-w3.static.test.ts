/**
 * @jest-environment node
 */
// Lane 2.3-home, the static side. K1 (the focus tile): the still and the canvas fill Payments with one token, and the
// focus piece carries its icon only. The page's own still matches the script's still. SA-1180 (2): a status colour
// marks a status and nothing else. The use-case cards carry no inline colour, and no filter recolours the end mark.
// Colours are read from the files, never typed; a sweep that finds nothing throws (L-202).
import * as fs from "fs";
import * as path from "path";
import * as vm from "vm";
import { readServedSitePage } from "@/lib/read-site-page";

const SITE = path.resolve(__dirname, "../../public/site");
const read = (file: string) => fs.readFileSync(path.join(SITE, file), "utf8");
const stripCss = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");

type Rule = { selectors: string[]; body: string };
/** Every rule with a body of declarations, inside @media and @supports too. */
const rulesOf = (css: string): Rule[] =>
  [...stripCss(css).matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
    selectors: (m[1] as string)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    body: m[2] as string,
  }));

/** The wheel script's still, as the script builds it (no page: no brand name, no hub image). */
const scriptStill = (): string => {
  const ctx: Record<string, unknown> = {};
  vm.createContext(ctx);
  vm.runInContext(read("graphics/rf-wheel-up.js"), ctx);
  const wheel = ctx.RFWheel as { staticHTML: () => string };
  return wheel.staticHTML();
};

/** The svg of a still, split into its pieces (a piece starts at its `rfw-ln` outline). */
const svgOf = (html: string): string => {
  const m = /<svg class="rfw-svg"[\s\S]*?<\/svg>/.exec(html);
  if (!m) throw new Error("no still svg found");
  return m[0];
};
const piecesOf = (svg: string): string[] => {
  const parts = svg.split('<path class="rfw-ln"').slice(1);
  if (parts.length !== 15) throw new Error(`expected 15 pieces, found ${parts.length}`);
  return parts;
};

describe("K1: the focus tile is one token, icon only", () => {
  const wheelCss = read("graphics/rf-wheel-up.css");
  const wheelJs = read("graphics/rf-wheel-up.js");

  it("the still's focus piece and the canvas fill read the same token", () => {
    const role = /\bfocus: "(--rf-wh-focus)"/.exec(wheelJs);
    if (!role) throw new Error("the script's focus role was not found");
    const rule = rulesOf(wheelCss).find((r) => r.selectors.includes(".rfw-w.f"));
    if (!rule) throw new Error("no .rfw-w.f rule");
    expect(rule.body).toContain(`fill:var(${role[1]})`);
    expect(rule.body).toContain(`stroke:var(${role[1]})`);
  });

  it("the focus wall colour stays a canvas wall colour: no still rule reads it", () => {
    expect(rulesOf(wheelCss).filter((r) => r.body.includes("--rf-wh-focus-wall"))).toEqual([]);
  });

  it("the script's still: nine outer pieces are named, the focus piece is not, and it keeps its icon", () => {
    const pieces = piecesOf(svgOf(scriptStill()));
    const outer = pieces.slice(0, 10);
    const focus = outer.filter((p) => / f" /.test(p));
    expect(focus).toHaveLength(1);
    expect(focus[0]).not.toContain("rfw-lb");
    expect(focus[0]).toContain('class="rfw-ic on"');
    const named = outer.filter((p) => p.includes('<text class="rfw-lb'));
    expect(named).toHaveLength(9);
  });

  it("the comment names the rule", () => {
    expect(wheelCss).toContain("Payments is copper, icon only, named in the legend");
  });
});

describe("the story's ring carries the script's fifteen parts, in the script's order", () => {
  // The page no longer holds a wheel still: its one wheel is drawn by home-scenes.js from the same fifteen parts.
  const page = readServedSitePage("home");
  const scriptNames = (): string[] => {
    const html = scriptStill();
    const label = /aria-label="The wheel: ([^"]*)"/.exec(html)?.[1] ?? "";
    return label
      .replace(/, all one system\.$/, "")
      .replace(", around ", ", ")
      .split(", ")
      .map((n) => n.toLowerCase().replace(/^and /, ""));
  };
  const ringNames = (): string[] => {
    const src = read("js/home-scenes.js");
    const lists = [...src.matchAll(/var (?:OUTER|INNER) = (\[\[[^;]*\]\]);/g)].map(
      (m) => JSON.parse((m[1] as string).replace(/\\u2019/g, "\u2019")) as string[][],
    );
    return lists.flat().map((p) => (p[1] as string).toLowerCase());
  };

  it("the ring lists the same fifteen names as the script's wheel", () => {
    const ring = ringNames();
    expect(ring).toHaveLength(15);
    const script = scriptNames();
    expect(script.length).toBe(15);
    expect(ring.map((n) => n.replace(/\u2019/g, "'"))).toEqual(
      script.map((n) => n.replace(/\u2019/g, "'")),
    );
  });

  it("the page lists what each of the fifteen parts does, once, beside the ring", () => {
    const at = page.indexOf('class="stx-parts sy-parts"');
    expect(at).toBeGreaterThan(-1);
    const list = page.slice(at, page.indexOf("</div>", at));
    expect(list.match(/<li><b>/g) ?? []).toHaveLength(15);
  });

  it("the story art holds each moving part once: one pill, one shadow, one hub, four mess pieces", () => {
    // a second pill sat visible at scroll 0, because the script only sets the first (browser check, 2026-11-26)
    const art = page.slice(
      page.indexOf("data-story-art"),
      page.indexOf("</figure>", page.indexOf("data-story-art")),
    );
    expect(art.match(/class="pill"/g) ?? []).toHaveLength(1);
    expect(art.match(/class="oshadow/g) ?? []).toHaveLength(1);
    expect(art.match(/class="hub"/g) ?? []).toHaveLength(1);
    expect(art.match(/class="mess /g) ?? []).toHaveLength(4);
  });

  it("the hub's mark is one image, drawn from the brand symbol token, with no colour typed on it", () => {
    const at = page.indexOf('<g class="hub">');
    const hub = page.slice(at, page.indexOf("</g>", at));
    expect(hub.match(/<image /g) ?? []).toHaveLength(1);
    expect(hub).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });
});

describe("SA-1185: soft is a surface, pills say their status", () => {
  const css = read("css/home.css");

  it("no color or stroke declaration in home.css reads --rf-soft", () => {
    const rules = rulesOf(css);
    if (rules.length < 100) throw new Error("expected the rules of home.css");
    const bad = rules.filter((r) =>
      /(?:^|;)\s*(?:color|stroke|fill|text-decoration-color)\s*:[^;]*--rf-soft/.test(r.body),
    );
    expect(bad.flatMap((r) => r.selectors)).toEqual([]);
  });

  /** A CSS length as px: px, rem and em (16px), clamp() by its smallest bound; null when it cannot be read. */
  const px = (v: string): number | null => {
    const t = v.trim();
    const c = /^clamp\(\s*([^,]+),/.exec(t);
    if (c) return px(c[1] as string);
    const m = /^([\d.]+)(px|rem|em)$/.exec(t);
    return m ? parseFloat(m[1] as string) * (m[2] === "px" ? 1 : 16) : null;
  };
  const largeText = (size: number, weight: number) =>
    size >= 24 || (size >= 18.66 && weight >= 700);

  it("the large-text rule reads rem, em and clamp, and the weight (fixtures)", () => {
    expect(px("1rem")).toBe(16);
    expect(px("clamp(1.2rem,2vw,30px)")).toBeCloseTo(19.2);
    expect(largeText(22, 700)).toBe(true);
    expect(largeText(22, 400)).toBe(false);
    expect(largeText(16, 700)).toBe(false);
    expect(largeText(24, 400)).toBe(true);
  });
});

describe("K2: a home section takes its surface from its band class", () => {
  it("no background rule for .sl in home.css or home-color.css", () => {
    const files = ["css/home.css", "css/home-color.css"].map((f) => rulesOf(read(f)));
    if (files.some((r) => r.length < 20)) throw new Error("expected rules in both files");
    const bad = files
      .flat()
      .filter(
        (r) =>
          r.selectors.some((x) => /^(?:\.home )?\.sl$/.test(x)) &&
          /(?:^|;)\s*background(?:-color)?\s*:/.test(r.body),
      );
    expect(bad.flatMap((r) => r.selectors)).toEqual([]);
  });

  it("the section is still bone through its class", () => {
    expect(readServedSitePage("home")).toMatch(/<section class="sl band-bone" id="sell"/);
  });
});

describe("home.html: pictures and cards by role", () => {
  const html = readServedSitePage("home");

  it("no use-case card carries an inline colour pair", () => {
    const cards = html.match(/class="inc-i"/g) ?? [];
    if (cards.length < 10) throw new Error(`expected the use-case cards, found ${cards.length}`);
    expect(html.match(/style="[^"]*--p[ci]:/g) ?? []).toEqual([]);
  });

  // Owner 2026-12-18: the logo used before the rename. As then, the dark closing band shows the 192 px
  // RouteFlow mark whitened by a filter, not a separately drawn reversed mark.
  it("the end mark is the RouteFlow mark whitened by a filter, as before the rename", () => {
    expect(html).toContain('<img class="end-mark" src="/site/img/routeflow-mark-192.png"');
    const css = read("css/home.css");
    const marks = rulesOf(css).filter((r) => r.selectors.some((s) => s.includes(".end-mark")));
    if (marks.length === 0) throw new Error("no .end-mark rule");
    expect(
      marks.filter((r) => /filter:\s*brightness\(0\)\s*invert\(1\)/.test(r.body)),
    ).toHaveLength(1);
  });
});

describe("the opening caption fits above the wheel on a short phone", () => {
  // Fixed 46/54 rows put the wheel's icons under the link at 390x667. From 540 to 799 px tall the captions share one cell, so the
  // tallest (the opening one) sets the row and the wheel scales to what is left under it.
  const css = read("css/home-scenes.css");
  const bodies = (selector: string) =>
    rulesOf(css)
      .filter((r) => r.selectors.includes(selector))
      .map((r) => r.body);

  it("the short-phone block is there and its rules say so", () => {
    // the 540 px floor keeps a phone held sideways on the old layout, where the wheel is large
    expect(css).toContain(
      "@media (max-width:899.98px) and (min-height:540px) and (max-height:799.98px),(max-width:479.98px) and (min-height:540px){",
    );
    expect(bodies(".js-motion .stx-grid").join(";")).toContain(
      "grid-template-rows:auto minmax(0,1fr)",
    );
    expect(bodies(".js-motion .stx-caps").join(";")).toContain("display:grid");
    expect(bodies(".js-motion .stx-cap").join(";")).toMatch(/position:static;grid-area:1\/1/);
    expect(bodies(".js-motion .stx-art").join(";")).toContain("align-self:stretch");
    expect(bodies(".js-motion .stx-cap[data-first] .hx-cta")).toHaveLength(1);
  });
});

describe("W-2516: a phone held sideways shows the caption and the wheel side by side", () => {
  // At 844x390 the 46/54 rows left the opening caption ~148 px for 313 px of words, and the wheel drew behind them.
  // A short wide window now takes two columns, the captions share one cell, and the type steps down.
  const css = read("css/home-scenes.css");
  const block = (() => {
    const at = css.indexOf("@media (max-height:539.98px) and (min-aspect-ratio:4/3){");
    if (at < 0) throw new Error("no sideways block");
    return css.slice(at, css.indexOf("\n}\n", at));
  })();

  it("puts the caption and the wheel in two columns", () => {
    expect(block).toContain(
      ".js-motion .stx-grid{grid-template-rows:minmax(0,1fr);grid-template-columns:minmax(0,52fr) minmax(0,48fr)",
    );
    expect(block).toMatch(/\.js-motion \.stx-cap\{position:static;grid-area:1\/1/);
    expect(block).toContain(".js-motion .stx-art{align-self:stretch;height:100%");
  });

  it("comes after the phone and desktop blocks, so it wins at every width", () => {
    expect(css.indexOf("@media (max-height:539.98px) and (min-aspect-ratio:4/3){")).toBeGreaterThan(
      css.lastIndexOf("@media (min-width:900px){"),
    );
  });

  it("the opened wheel sits level with its caption, not high in its cell", () => {
    expect(read("js/home-scenes.js")).toContain("OP = { x: 200, y: 196 }");
  });
});
