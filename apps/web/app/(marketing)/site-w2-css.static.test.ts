/**
 * @jest-environment node
 */
// Lane 2.1b, the shared stylesheets (site, mobile, home, home-up): the matched fallback face for the font (T43 font
// rule), the three band roles, the flat header, the label pill that reads the same at every width (P13), the one
// no-break class (P15 CSS half), the plan-table header baseline (P14), and one focus-ring token that holds 3:1 on
// white, bone and ink without a list of selectors (D-4). Everything is read from the files at test time; a sweep that
// finds nothing throws.
import * as fs from "fs";
import * as path from "path";
import { JSDOM } from "jsdom";
import { readServedSitePage } from "@/lib/read-site-page";
import { STATIC_SITE_PAGE_NAMES, type StaticSitePage } from "@/lib/static-site-page";

const WEB = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(WEB, rel), "utf8");
const strip = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");
const SITE = strip(read("public/site/css/site.css"));
const MOBILE = strip(read("public/site/css/mobile.css"));
/** palette.json, read at test time: no colour is typed in this file. */
const PALETTE = JSON.parse(
  fs.readFileSync(path.resolve(WEB, "../../packages/types/brand/palette.json"), "utf8"),
).color as Record<string, string>;

type Rule = { selectors: string[]; decls: Record<string, string> };
/** Top-level rules and the rules inside @media / @supports, with comments stripped. */
const rulesOf = (css: string): Rule[] => {
  const out: Rule[] = [];
  const walk = (text: string) => {
    let i = 0;
    while (i < text.length) {
      const open = text.indexOf("{", i);
      if (open < 0) break;
      const head = text.slice(i, open).trim();
      let depth = 1;
      let j = open + 1;
      while (j < text.length && depth > 0) {
        if (text[j] === "{") depth++;
        else if (text[j] === "}") depth--;
        j++;
      }
      const body = text.slice(open + 1, j - 1);
      if (head.startsWith("@media") || head.startsWith("@supports")) walk(body);
      else if (!head.startsWith("@")) {
        const decls: Record<string, string> = {};
        for (const d of body.split(";")) {
          const k = d.indexOf(":");
          if (k > 0) decls[d.slice(0, k).trim()] = d.slice(k + 1).trim();
        }
        out.push({ selectors: head.split(",").map((s) => s.trim()), decls });
      }
      i = j;
    }
  };
  walk(css);
  return out;
};
const rulesFor = (css: string, sel: string): Rule[] => {
  const hits = rulesOf(css).filter((r) => r.selectors.includes(sel));
  if (hits.length === 0) throw new Error(`no rule for ${sel}`);
  return hits;
};
const declOf = (css: string, sel: string, prop: string): string[] =>
  rulesFor(css, sel)
    .map((r) => r.decls[prop])
    .filter((v): v is string => v !== undefined);

const faceOf = (css: string, family: string): string => {
  const m = [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)].find((x) =>
    (x[1] as string).includes(`font-family:"${family}"`),
  );
  if (!m) throw new Error(`no @font-face for ${family}`);
  return (m[1] as string).replace(/\s+/g, "");
};

describe("font: a matched fallback face, so a swap shifts nothing", () => {
  const css = read("public/site/css/site.css");

  it("site.css has a Geist Fallback face over the local Arial", () => {
    const face = faceOf(css, "Geist Fallback");
    expect(face).toContain('src:local("Arial")');
  });

  it("its overrides are the ones the landing page carries", () => {
    const landing = faceOf(
      readServedSitePage("landing", { websiteId: undefined }),
      "Geist Fallback",
    );
    const pick = (face: string) =>
      ["size-adjust", "ascent-override", "descent-override", "line-gap-override"].map((p) => {
        const m = new RegExp(`${p}:([^;}]+)`).exec(face);
        if (!m) throw new Error(`no ${p}`);
        return `${p}:${m[1]}`;
      });
    expect(pick(faceOf(css, "Geist Fallback"))).toEqual(pick(landing));
  });

  it("the face is second in the body stack, after Geist", () => {
    const stack = declOf(SITE, "body", "font-family")[0] as string;
    expect(stack.startsWith('"Geist","Geist Fallback",')).toBe(true);
  });

  it("the shared font line of rf-graphics.css is the one the pin keeps", () => {
    expect(read("public/site/graphics/rf-graphics.css")).toContain(
      '--rf-font:"Geist","Geist Fallback",system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;',
    );
  });
});

describe("band roles: white, bone and ink, as tokens, in site.css only", () => {
  const ROLES: Array<[string, string, string]> = [
    [".band-white", "var(--rf-white)", "var(--rf-text)"],
    [".band-bone", "var(--rf-soft)", "var(--rf-text)"],
    [".band-ink", "var(--rf-panel)", "var(--rf-on-panel)"],
  ];

  it.each(ROLES)("%s paints %s with %s text", (sel, bg, fg) => {
    const rules = rulesFor(SITE, sel);
    expect(rules.map((r) => r.decls.background)).toContain(bg);
    expect(rules.map((r) => r.decls.color)).toContain(fg);
    for (const r of rules) {
      for (const v of Object.values(r.decls)) expect(v).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(/i);
    }
  });

  it("mobile.css paints no band: no background on a section, the pricing top, the home pricing or a card", () => {
    const rules = rulesOf(MOBILE);
    expect(rules.length).toBeGreaterThan(10);
    for (const r of rules) {
      for (const sel of r.selectors) {
        if (/\.section|\.pg-top|#pricing|\.risk|\.pl-wrap/.test(sel)) {
          expect({ sel, bg: r.decls.background, image: r.decls["background-image"] }).toEqual({
            sel,
            bg: undefined,
            image: undefined,
          });
        }
      }
    }
    expect(MOBILE).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(MOBILE).not.toContain("gradient(");
  });
});

describe("the header is flat: a token background on a one-pixel line, no blur", () => {
  it("the header rule has a token background, the ring, no backdrop filter", () => {
    const rules = rulesFor(SITE, ".site-header");
    const base = rules.find((r) => r.decls.position === "sticky");
    if (!base) throw new Error("no sticky .site-header rule");
    expect(base.decls.background).toBe("var(--rf-white)");
    expect(base.decls["box-shadow"]).toBe("var(--rf-ring)");
    expect(base.decls["backdrop-filter"]).toBeUndefined();
    expect(SITE).not.toContain("backdrop-filter");
  });

  it("an ink header takes the panel token", () => {
    expect(declOf(SITE, ".site-header.on-dark", "background")).toEqual(["var(--rf-panel)"]);
  });
});

describe("P13: the pricing label is one rule in site.css", () => {
  // owner 12-22 (unslop): section labels are plain text with a dot in the accent colour, no pill
  it("is a plain blue label with a dot in site.css and is gone from mobile.css", () => {
    const d = rulesFor(SITE, ".pg-top .eyebrow")[0]!.decls;
    expect(d.display).toBe("inline-flex");
    expect(d["border-radius"]).toBeUndefined();
    expect(d.background).toBeUndefined();
    expect(d.color).toBe("var(--rf-accent)");
    expect(declOf(SITE, ".pg-top .eyebrow::before", "background")).toEqual(["var(--rf-accent)"]);
    expect(MOBILE).not.toContain(".pg-top .eyebrow");
  });
});

describe("P15 (CSS half): .nb holds a phrase on one line at every width", () => {
  it("site.css defines it, mobile.css does not repeat it", () => {
    expect(declOf(SITE, ".nb", "white-space")).toEqual(["nowrap"]);
    expect(MOBILE).not.toContain(".nb{");
  });
});

describe("P01: the plan cards in a row are the same height, and nothing inside a card is pushed apart", () => {
  it("the plan grid stretches its cards, and no list is pushed down by an auto margin", () => {
    expect(declOf(SITE, ".pgrid", "align-items")).toEqual(["stretch"]);
    expect(declOf(SITE, ".pcard .checks", "margin-top")).not.toContain("auto");
  });
});

describe("P14: the plan-table header cells share a baseline", () => {
  it(".pl thead th aligns to the bottom", () => {
    expect(declOf(SITE, ".pl thead th", "vertical-align")).toEqual(["bottom"]);
  });
});

/** Selectors that paint the panel but match nothing in a served static page: set at run time (SA-1203 A11 C6). */
// .band-ink: used by no static page (a role class for the React pages); .site-header.on-dark: the class is set by script.
const RUN_TIME_ONLY: string[] = [".band-ink", ".site-header.on-dark"];
/** Surfaces painted with the ink token, directly or as --rf-text or --rf-btn (A10). None has a focusable element inside it; some (.btn-primary, .cta) are controls themselves. The walk reads rings on every row against the live backdrop, so it needs no list of bands. */
const INK_SURFACES: string[] = [
  ".btn-primary",
  ".cta",
  ".gs-n",
  ".home .inc-i .inc-ic",
  ".pd-cross li",
  ".pd-tick li",
];
/** The tokens that resolve to the ink colour the walk calls a band: the ink itself, the text token and the button token (S4, S15). */
const INK_TOKENS: string[] = ["--rf-ink", "--rf-text", "--rf-btn"]; // --rf-btn is the site blue since 12-22, dark like ink

describe("D-4: one focus token, set by the band, never a list of selectors", () => {
  const CSS_FILES = (): string[] => {
    const out: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(path.join(WEB, dir), { withFileTypes: true })) {
        const rel = `${dir}/${e.name}`;
        if (e.isDirectory()) walk(rel);
        else if (e.name.endsWith(".css")) out.push(rel);
      }
    };
    walk("public/site");
    out.push("components/site-frame/site-frame.css");
    return out;
  };
  const graphics = strip(read("public/site/graphics/rf-graphics.css"));

  // SA-1203 A5: the ring is ink (on-panel on the two dark panels), one token change; R17 has no ring job.
  it("the global ring reads --rf-focus, and the root sets it to the text token", () => {
    expect(declOf(SITE, ":focus-visible", "outline")).toEqual(["3px solid var(--rf-focus)"]);
    expect(declOf(graphics, ":root", "--rf-focus")).toEqual(["var(--rf-text)"]);
  });

  it("the retired --ring-c is named nowhere in the site css", () => {
    const files = CSS_FILES();
    expect(files.length).toBeGreaterThan(10);
    for (const f of files) {
      expect({ f, hit: read(f).includes("--ring-c") }).toEqual({ f, hit: false });
    }
    // The landing page's own inline style, as a visitor gets it.
    expect([...STATIC_SITE_PAGE_NAMES]).toContain("landing");
    const landing = readServedSitePage("landing", { websiteId: undefined });
    expect(landing.length).toBeGreaterThan(5000);
    expect(landing.includes("--ring-c")).toBe(false);
  });

  it("no rule recolours the ring by naming a panel under :focus-visible", () => {
    const sels = rulesOf(SITE).flatMap((r) => r.selectors);
    expect(sels.filter((s) => s.includes(":focus-visible"))).toEqual([":focus-visible"]);
  });

  // SA-1203 A10: a dark panel carries its own ring colour. Any rule body, or inline style, that paints the
  // panel background (var(--rf-panel)) must set --rf-focus:var(--rf-on-panel) in the SAME body, so a new
  // panel cannot be added with the ink ring (1:1 on ink). It replaces the earlier pins of a fixed list of
  // scopes (.pb, .end, .price) and pins no count. Every declaration is read: `!important`, extra values
  // (`var(--rf-panel) url(...)`), inner spaces, and `background:none;background-color:var(--rf-panel)`.
  const norm = (v: string) => v.replace(/!important/gi, "").replace(/\s+/g, "");
  const paintsPanel = (decls: Record<string, string>) =>
    ["background", "background-color"].some((k) =>
      norm(decls[k] ?? "").includes("var(--rf-panel)"),
    );
  const setsOnPanel = (decls: Record<string, string>) =>
    norm(decls["--rf-focus"] ?? "") === "var(--rf-on-panel)";
  // A white surface inside a dark panel puts the text ring back: the panel's white ring is 1:1 on it (W-3299).
  const whiteSetsText = (decls: Record<string, string>) =>
    norm(decls["background"] ?? "") === "var(--rf-white)" &&
    norm(decls["--rf-focus"] ?? "") === "var(--rf-text)";
  const inlineDecls = (style: string): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const d of style.split(";")) {
      const k = d.indexOf(":");
      if (k > 0) out[d.slice(0, k).trim().toLowerCase()] = d.slice(k + 1).trim();
    }
    return out;
  };

  // The only :root scopes that may set the ring: the graphics file's and landing's own <style> (the ink
  // default is defined there). A :root anywhere else that sets it fails, whatever the value (SA-1203 A11 C7).
  const judgeFocus = (
    source: string,
    rules: Rule[],
    rootOk: boolean,
    panelOffenders: string[],
    setters: Array<{ where: string; ok: boolean }>,
  ) => {
    for (const r of rules) {
      const where = `${source} :: ${r.selectors.join(", ")}`;
      if (paintsPanel(r.decls) && !setsOnPanel(r.decls)) panelOffenders.push(where);
      if (r.decls["--rf-focus"] === undefined) continue;
      if (r.selectors.every((s) => s === ":root") && rootOk) continue;
      if (r.selectors.includes(":root"))
        panelOffenders.push(`${where} (a :root setter out of scope)`);
      setters.push({ where, ok: setsOnPanel(r.decls) || whiteSetsText(r.decls) });
    }
  };

  it("an out-of-scope :root setter and a new panel with no setter are both caught (planted fixtures, W5 and W7 static halves)", () => {
    const run = (css: string, source: string, rootOk: boolean) => {
      const offenders: string[] = [];
      const setters: Array<{ where: string; ok: boolean }> = [];
      judgeFocus(source, rulesOf(css), rootOk, offenders, setters);
      return { offenders, setters };
    };
    // C7: a :root that sets --rf-focus outside the two exempt scopes is an offence, whatever the value
    for (const v of ["var(--rf-white)", "var(--rf-on-panel)", "#fff"]) {
      const r = run(`:root{--rf-focus:${v}}`, "public/site/css/site.css", false);
      expect(r.offenders.join()).toContain("a :root setter out of scope");
    }
    // ...and is accepted in the graphics file and landing's <style>
    expect(
      run(":root{--rf-focus:var(--rf-text)}", "public/site/graphics/rf-graphics.css", true),
    ).toEqual({
      offenders: [],
      setters: [],
    });
    // W5 (static half): a new dark band that paints the panel and sets no ring token
    const w5 = run(
      ".t16-w5{background:var(--rf-panel);padding:48px}",
      "public/site/css/site.css",
      false,
    );
    expect(w5.offenders).toEqual(["public/site/css/site.css :: .t16-w5"]);
    expect(
      run(".t16-w5{background:var(--rf-panel);--rf-focus:var(--rf-on-panel)}", "x.css", false)
        .offenders,
    ).toEqual([]);
    // W-3299: only a white surface may set the text ring, and only the text ring
    const oks = (body: string) => run(`.q{${body}}`, "x.css", false).setters.map((x) => x.ok);
    expect(oks("background:var(--rf-white);--rf-focus:var(--rf-text)")).toEqual([true]);
    expect(oks("background:var(--rf-white);--rf-focus:var(--rf-accent)")).toEqual([false]);
    expect(oks("--rf-focus:var(--rf-text)")).toEqual([false]);
  });

  it("the panel pin reads every form of the declaration (planted fixtures)", () => {
    const bodies = [
      "background:var(--rf-panel)!important",
      "background:var(--rf-panel) url(x.png)",
      "background:var( --rf-panel )",
      "background:none;background-color:var(--rf-panel)",
      "background-color:var(--rf-panel) !important",
    ];
    for (const b of bodies) {
      const decls = rulesOf(`.x{${b}}`)[0]?.decls ?? {};
      expect({ b, v: paintsPanel(decls) }).toEqual({ b, v: true });
      expect({ b, v: setsOnPanel(decls) }).toEqual({ b, v: false });
    }
    expect(paintsPanel(inlineDecls("color:red;background:var(--rf-panel)"))).toBe(true);
    expect(paintsPanel(rulesOf(".x{background:var(--rf-white)}")[0]?.decls ?? {})).toBe(false);
    expect(
      setsOnPanel(rulesOf(".x{--rf-focus:var(--rf-on-panel) !important}")[0]?.decls ?? {}),
    ).toBe(true);
    expect(setsOnPanel(rulesOf(".x{--rf-focus:var(--rf-white)}")[0]?.decls ?? {})).toBe(false);
  });

  // C6 (SA-1203 A11): the walk finds dark bands BY COLOUR (any element whose computed background is the
  // resolved --rf-panel); A10 finds them by their CSS. As far as statics can tell, they are the same surfaces:
  //  - COVERED: --rf-panel is the deep blue (owner 12-22); every selector A10 finds matches an element in a served page (or
  //    is on the pinned list of selectors that exist only at run time); the surfaces painted with --rf-ink
  //    directly (the walk's colour match finds them, A10 does not) are a pinned list with no focusable
  //    element inside.
  //  - NOT COVERABLE here: the computed cascade (a later rule overriding the background), classes added by
  //    script (on-dark, open), @media state, the React pages (privacy, terms, sign-in, 404), pseudo-elements,
  //    and surfaces painted a typed or other token that happens to equal ink. The slot walk covers those.
  it("the selectors A10 pins are the surfaces the walk would call bands, as far as statics can tell", () => {
    const decl = (css: string, sel: string, prop: string) =>
      rulesOf(css)
        .filter((r) => r.selectors.includes(sel))
        .map((r) => r.decls[prop]);
    expect(decl(graphics, ":root", "--rf-panel")).toEqual(["var(--rf-blue-deep)"]);
    const stateless = (sel: string) =>
      sel.replace(/::?(?:before|after|hover|focus-visible|focus|active)\b/g, "");
    const panelSelectors = new Set<string>();
    const inkSelectors = new Set<string>();
    const collect = (rules: Rule[]) => {
      for (const r of rules) {
        const bg = norm(r.decls["background"] ?? r.decls["background-color"] ?? "");
        // SA-1203 A12 S15 (L3): --rf-text and --rf-btn are the ink token too, so a surface painted with them is an ink surface.
        const set = bg.includes("var(--rf-panel)")
          ? panelSelectors
          : INK_TOKENS.some((t) => bg.includes(`var(${t})`))
            ? inkSelectors
            : null;
        if (set) for (const sel of r.selectors) set.add(stateless(sel));
      }
    };
    for (const f of CSS_FILES()) collect(rulesOf(strip(read(f))));
    const docs: Document[] = [];
    for (const name of STATIC_SITE_PAGE_NAMES) {
      const html = readServedSitePage(name, { websiteId: undefined });
      docs.push(new JSDOM(html).window.document);
      for (const m of html.matchAll(/<style([^>]*)>([\s\S]*?)<\/style>/gi)) {
        if (/\sid="brand-tokens"/.test(m[1] as string)) continue;
        collect(rulesOf(strip(m[2] as string)));
      }
    }
    const matches = (sel: string) => {
      let n = 0;
      for (const d of docs) {
        try {
          n += d.querySelectorAll(sel).length;
        } catch {
          return -1;
        }
      }
      return n;
    };
    expect(panelSelectors.size).toBeGreaterThanOrEqual(12);
    const unmatched = [...panelSelectors].filter((s) => matches(s) === 0).sort();
    expect({ unmatched }).toEqual({ unmatched: RUN_TIME_ONLY });
    // surfaces painted with the ink token itself: a pinned list, none holding a focusable element
    expect([...inkSelectors].sort()).toEqual(INK_SURFACES);
    const FOCUSABLE = [
      "a[href]",
      "button",
      "input",
      "select",
      "textarea",
      "summary",
      '[tabindex]:not([tabindex="-1"])',
    ];
    for (const sel of INK_SURFACES)
      for (const d of docs) {
        const inside = FOCUSABLE.map((q) => `${sel} ${q}`).join(", ");
        expect({ sel, n: d.querySelectorAll(inside).length }).toEqual({ sel, n: 0 });
      }
  });

  it("every rule or inline style that paints the panel background sets --rf-focus to the on-panel text token in the same body", () => {
    const panelOffenders: string[] = [];
    const setters: Array<{ where: string; ok: boolean }> = [];
    const GRAPHICS = "public/site/graphics/rf-graphics.css";
    const judge = (source: string, rules: Rule[], rootOk: boolean) =>
      judgeFocus(source, rules, rootOk, panelOffenders, setters);
    for (const f of CSS_FILES()) judge(f, rulesOf(strip(read(f))), f === GRAPHICS);
    for (const name of STATIC_SITE_PAGE_NAMES) {
      const html = readServedSitePage(name, { websiteId: undefined });
      for (const m of html.matchAll(/<style([^>]*)>([\s\S]*?)<\/style>/gi)) {
        if (/\sid="brand-tokens"/.test(m[1] as string)) continue;
        judge(`${name}.html <style>`, rulesOf(strip(m[2] as string)), name === "landing");
      }
      for (const m of html.matchAll(/\sstyle="([^"]*)"/g)) {
        const d = inlineDecls(m[1] as string);
        if (paintsPanel(d) && !setsOnPanel(d)) panelOffenders.push(`${name}.html style="${m[1]}"`);
      }
    }
    expect(panelOffenders.sort()).toEqual([]);
    expect(setters.filter((x) => !x.ok).map((x) => x.where)).toEqual([]);
  });

  it("the roles hold 3:1: the accent on white and bone, the on-panel accent on the panel", () => {
    const lum = (hex: string) => {
      const [r, g, b] = [1, 3, 5].map((i) => {
        const v = parseInt(hex.slice(i, i + 2), 16) / 255;
        return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * (r as number) + 0.7152 * (g as number) + 0.0722 * (b as number);
    };
    const ratio = (x: string, y: string) => {
      const [hi, lo] = [lum(x), lum(y)].sort((m, n) => n - m);
      return ((hi as number) + 0.05) / ((lo as number) + 0.05);
    };
    expect(ratio(PALETTE.copper as string, PALETTE.white as string)).toBeGreaterThanOrEqual(3);
    expect(ratio(PALETTE.copper as string, PALETTE.bone as string)).toBeGreaterThanOrEqual(3);
    expect(ratio(PALETTE["copper-light"] as string, PALETTE.ink as string)).toBeGreaterThanOrEqual(
      3,
    );
  });
});

describe("T21: the box art tokens read the palette", () => {
  const css = strip(read("public/site/graphics/rf-graphics.css"));
  const decls = new Map<string, string>();
  for (const m of css.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;}]+)/g)) {
    if (!decls.has(m[1] as string)) decls.set(m[1] as string, (m[2] as string).trim());
  }
  /** Follow var(--x) links to a typed hex, or to a palette key through --brand-<key>. */
  const resolve = (name: string, seen = new Set<string>()): string => {
    if (seen.has(name)) throw new Error(`cycle at ${name}`);
    seen.add(name);
    const brand = /^--brand-(.+)$/.exec(name);
    if (brand) return (PALETTE[brand[1] as string] ?? "").toUpperCase();
    const v = decls.get(name);
    if (v === undefined) throw new Error(`${name} is not declared`);
    const ref = /^var\((--[a-z0-9-]+)\)$/.exec(v);
    if (ref) return resolve(ref[1] as string, seen);
    if (/^#[0-9a-f]{6}$/i.test(v)) return v.toUpperCase();
    throw new Error(`${name}: ${v} is neither a var nor a six digit hex`);
  };
  const lum = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => {
      const v = parseInt(hex.slice(i, i + 2), 16) / 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * (r as number) + 0.7152 * (g as number) + 0.0722 * (b as number);
  };

  // SA-1203 A5: box art is not an app picture, so it leaves copper for kraft; the pins are the two values,
  // and neither may equal any copper value in the palette (site-repaint-1a pins the same by value).
  it("the front and side are kraft values, and neither is a copper value of the palette", () => {
    expect(resolve("--rf-box-front")).toBe("#9A8260");
    expect(resolve("--rf-box-side")).toBe("#6E5A40");
    const copper = Object.entries(PALETTE)
      .filter(([k]) => k.startsWith("copper"))
      .map(([, v]) => v.toUpperCase());
    expect(copper).not.toContain(resolve("--rf-box-front"));
    expect(copper).not.toContain(resolve("--rf-box-side"));
  });

  it("the top is a lighter warm tint that is no palette value", () => {
    const top = resolve("--rf-box-top");
    expect(Object.values(PALETTE).map((v) => v.toUpperCase())).not.toContain(top);
    // ux-spec section 3, the one typed tint: the top has no palette value, so it is pinned here.
    expect(top).toBe("#EACBB3");
    expect(lum(top)).toBeGreaterThan(lum(resolve("--rf-box-front")));
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(top.slice(i, i + 2), 16));
    expect((r as number) > (g as number) && (g as number) > (b as number)).toBe(true);
  });

  it("no art role is built from a retired name, and each one is declared", () => {
    const retired =
      /--rf-(?:brand-\d+|on-navy|link-on-navy|tint|ink-[23]|sun|coral|mint|ok|sh-(?:card|sample|win))(?![\w-])/;
    const roles = ["--rf-road", "--rf-pill-bg", "--rf-pill-fg", "--rf-cargo", "--rf-cargo-mark"];
    for (const n of [...roles, "--rf-disc-a", "--rf-disc-b", "--rf-disc-c"]) {
      expect(decls.has(n)).toBe(true);
      expect(retired.test(decls.get(n) as string)).toBe(false);
    }
  });
});

describe("font: the frame pages and the scene already have the fallback face", () => {
  it("every page that links rf-graphics.css also links site.css, which holds both faces", () => {
    const served = (page: StaticSitePage) => readServedSitePage(page, { websiteId: undefined });
    const linking = [...STATIC_SITE_PAGE_NAMES].filter((n) =>
      served(n).includes("graphics/rf-graphics.css"),
    );
    expect(linking.length).toBeGreaterThan(5);
    for (const n of linking) {
      expect({ n, site: served(n).includes("/site/css/site.css") }).toEqual({ n, site: true });
    }
    expect(read("components/site-frame/SiteFrame.tsx")).toContain('href="/site/css/site.css"');
    const css = read("public/site/css/site.css");
    expect(() => faceOf(css, "Geist")).not.toThrow();
    expect(() => faceOf(css, "Geist Fallback")).not.toThrow();
  });
});
