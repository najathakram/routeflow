import * as fs from "fs";
import * as path from "path";

/**
 * W-2468 — the `.strike` rule (original, pre-discount prices) used `--ink-400`, about 2.9:1 on
 * white. It now uses `--ink-500` (#5c6b82, about 5.3:1) so struck prices meet the 4.5:1 text
 * contrast of WCAG 1.4.3. This reads globals.css as text and pins the rule and the token value.
 */

const css = fs.readFileSync(path.join(__dirname, "globals.css"), "utf8");

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(fg: string, bg: string): number {
  const [a, b] = [luminance(fg), luminance(bg)].sort((x, y) => y - x);
  return (a + 0.05) / (b + 0.05);
}

describe("globals.css .strike contrast (W-2468)", () => {
  const block = /\.strike\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";

  it("finds the .strike block", () => {
    expect(block).not.toBe("");
  });

  it("colors struck prices with --ink-500", () => {
    expect(block).toMatch(/color:\s*var\(--ink-500\)\s*;/);
  });

  it("still draws the line-through", () => {
    expect(block).toMatch(/text-decoration:\s*line-through\s*;/);
  });

  it("defines --ink-500 as #5c6b82 in :root", () => {
    const root = /:root\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(root).toMatch(/--ink-500:\s*#5c6b82\s*;/i);
  });

  it("has at least 4.5:1 contrast on white", () => {
    expect(contrast("#5c6b82", "#ffffff")).toBeGreaterThanOrEqual(4.5);
  });
});
