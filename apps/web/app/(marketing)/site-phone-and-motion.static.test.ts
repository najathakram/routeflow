/**
 * @jest-environment node
 */
// Site audit 2026-11-02, section 6: pins for the phone menu and footer, and for the figures that
// moved while a visitor paused. Static scans of the ported pages in public/site (no rendering).
import * as fs from "fs";
import * as path from "path";

const SITE = path.resolve(__dirname, "../../public/site");
const read = (file: string) => fs.readFileSync(path.join(SITE, file), "utf8");
const PAGES = [
  "home.html",
  "product.html",
  "pricing.html",
  "getting-started.html",
  "does-and-doesnt.html",
  "data-in-and-out.html",
  "security.html",
  "company.html",
  "contact.html",
  "use-cases.html",
  "for-stores.html",
];
const DEPTH = ["does-and-doesnt", "data-in-and-out", "security"];

const mobileMenu = (html: string) => {
  const start = html.indexOf('class="mobile-menu"');
  return html.slice(start, html.indexOf("</nav>", start));
};
const footer = (html: string) => html.slice(html.indexOf('<footer class="site-footer"'));

describe("phone menu and footer reach the three depth pages", () => {
  it.each(PAGES)("%s: the phone menu links all three, and Pricing once", (file) => {
    const menu = mobileMenu(read(file));
    for (const slug of DEPTH) expect(menu).toContain(`href="/${slug}"`);
    expect(menu.match(/>Pricing<\/a>/g)).toHaveLength(1);
  });

  it.each(PAGES)("%s: footer links to the depth pages are marked for the phone", (file) => {
    const marked = footer(read(file)).match(/<li class="foot-depth">/g) ?? [];
    // a page does not link to itself in its own footer column
    expect(marked.length).toBeGreaterThanOrEqual(2);
  });

  // W-1265 (owner, 11-28): every footer link stays in the footer at phone width, never moved to the
  // menu, so no rule in the site's CSS hides a footer column, line or link at any width.
  it("the phone footer no longer keeps only the marked items of the Explore column", () => {
    const css = read("css/site.css");
    expect(css).not.toContain(".footer-grid>:nth-child(2) li:not(.foot-depth){display:none}");
    expect(css).not.toMatch(/\.footer-grid>:nth-child\(2\),\.footer-grid>:nth-child\(3\)/);
  });

  it.each(["css/site.css", "css/mobile.css"])("%s hides no part of the footer", (file) => {
    const hides =
      read(file).match(/[^{}]*(?:footer|foot-)[^{}]*\{[^}]*display:\s*none[^}]*\}/g) ?? [];
    expect(hides.map((r) => r.trim())).toEqual([]);
  });

  it("the header Pricing pill steps aside while the phone menu is open", () => {
    expect(read("css/site.css")).toContain(
      ".js body.menu-open .site-header.hero-btn-in .nav-price{display:none}",
    );
  });
});

describe("no figure counts through a wrong value while scroll holds it", () => {
  const wheel = read("graphics/rf-wheel-up.js");

  it("the wheel's order total is the sum of its lines from the first frame", () => {
    expect(wheel).toContain('row("Total", "", "$111.00", "t")');
    expect(wheel).not.toContain('num(0, 111, "u")');
  });

  it("the wheel's paid invoice shows the zero balance beside the payment received", () => {
    expect(wheel).toContain('row("Balance due", "", "$0.00", "t")');
    expect(wheel).not.toContain('num(163.8, 0, "u")');
  });

  it("the plan cards' customer counts do not count up", () => {
    const home = read("js/home-up.js");
    expect(home).not.toContain("pm-n b[data-plan]");
    expect(home).not.toMatch(/e\.textContent = Math\.round\(q\.v\)/);
  });
});

describe("wheel pieces are explained and legible on a phone", () => {
  it("home lists what every part does: a plain list without script and in print, left out while the story plays", () => {
    const html = read("home.html");
    const list = html.slice(html.indexOf('class="stx-parts sy-parts"'));
    const items = list.slice(0, list.indexOf("</div>")).match(/<li><b>/g) ?? [];
    expect(items).toHaveLength(15);
    expect(read("css/home-scenes.css")).toContain(".js-motion .stx-parts{display:none}");
  });
});
