import { readFileSync } from "fs";
import path from "path";

const css = readFileSync(path.join(__dirname, "setup.css"), "utf8");

/** The token block: the first rule, `.surface-admin { --su-...: value; }`. */
const block = css.slice(
  css.indexOf(".surface-admin"),
  css.indexOf("}", css.indexOf(".surface-admin")),
);
const tok = (name: string): string => {
  const m = block.match(new RegExp(`--su-${name}:\\s*([^;]+);`));
  if (!m) throw new Error(`token --su-${name} is not declared`);
  return m[1].trim();
};

type Rgb = [number, number, number];
const hex = (h: string): Rgb => {
  const n = parseInt(h.replace("#", ""), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
const lum = ([r, g, b]: Rgb) => {
  const f = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
};
const ratio = (a: Rgb, b: Rgb) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
/** A token that is `rgb(r g b / a)` laid over a solid. */
const over = (t: string, under: Rgb): Rgb => {
  const m = t.match(/rgb\((\d+) (\d+) (\d+) \/ ([\d.]+)\)/);
  if (!m) throw new Error(`not an rgb() token: ${t}`);
  const a = Number(m[4]);
  return [1, 2, 3].map((i) => Math.round(Number(m[i]) * a + under[i - 1] * (1 - a))) as Rgb;
};

describe("Setup tokens (W-1954 A2a)", () => {
  const page = hex(tok("page"));
  const card = hex(tok("card"));
  const raised = hex(tok("raised"));

  // "hairline" is the visible card and section edge (--su-edge). The row dividers (--su-line, 1.72) are decoration in the
  // approved design v2, so WCAG 1.4.11 does not apply to them; the next test pins where --su-line may be used.
  it("card on page, hairline, selected section, Find edge, off switch are each 3:1 or more", () => {
    const hairline = hex(tok("edge"));
    expect(ratio(hairline, page)).toBeGreaterThanOrEqual(3);
    expect(ratio(hairline, card)).toBeGreaterThanOrEqual(3);
    expect(ratio(hex(tok("edge")), page)).toBeGreaterThanOrEqual(3);
    expect(ratio(hex(tok("edge")), card)).toBeGreaterThanOrEqual(3);
    expect(ratio(hex(tok("edge")), raised)).toBeGreaterThanOrEqual(3);
    for (const under of [page, card, raised]) {
      expect(ratio(hex(tok("ctl-edge")), under)).toBeGreaterThanOrEqual(3);
    }
    const tint = over(tok("accent-tint"), page);
    expect(ratio(hex(tok("accent-edge")), tint)).toBeGreaterThanOrEqual(3);
    expect(ratio(hex(tok("accent-edge")), card)).toBeGreaterThanOrEqual(3);
  });

  it("--su-line is used only for row and cell dividers, never for a control edge or a card edge", () => {
    const rules = [
      ...css
        .replace(block, "")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .matchAll(/([^{}]+)\{([^{}]*)\}/g),
    ];
    const users = rules.filter(([, , body]) => body.includes("var(--su-line)"));
    const DIVIDERS = [".su-cell", ".su-meta", ".su-fact", ".su-skel", ".su-row"];
    expect(users.length).toBeGreaterThan(0);
    for (const [, selector, body] of users) {
      const sel = selector.trim().replace(/\s+/g, " ");
      expect(DIVIDERS.some((d) => sel.startsWith(d))).toBe(true);
      // a divider is one side (border-top / border-left); never the whole-box `border:`
      expect(body).not.toMatch(/(^|[;\s])border:\s*[^;]*var\(--su-line\)/);
      expect(body).not.toMatch(/border-(right|bottom):[^;]*var\(--su-line\)/);
    }
  });

  it("body and secondary text read at 4.5:1 or more on the card and the page", () => {
    for (const t of ["tx", "tx-strong", "tx-2", "accent-tx"]) {
      expect(ratio(hex(tok(t)), card)).toBeGreaterThanOrEqual(4.5);
      expect(ratio(hex(tok(t)), page)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("white text on the primary fill reads at 4.5:1 or more", () => {
    expect(ratio(hex(tok("white")), hex(tok("accent")))).toBeGreaterThanOrEqual(4.5);
  });

  it("no raw hex colour outside the token block", () => {
    const rest = css.replace(block, "");
    expect(rest.match(/#[0-9a-fA-F]{3,8}\b/g)).toBeNull();
    expect(rest.match(/\brgba?\(/g)).toBeNull();
  });
});
