/**
 * @jest-environment node
 */
// W4 2.5a: every served page shows the everyday name, the structured data on the home page names
// `officialName`, and the pages link only the brand mailboxes. The owner took the site back to RouteFlow
// on 2026-12-18, so the site has one name again: no former-name line and no other name on any page.
// The test reads the names from brand.json; only the "one name" pin and the fixture name are typed.
import * as fs from "fs";
import * as path from "path";
import { SITE_BRAND as BRAND, footerLine, siteFooterLine } from "@routeflow/types/brand";
import { STATIC_SITE_PAGE_NAMES, type StaticSitePage } from "@/lib/static-site-page";
import { readServedSitePage } from "@/lib/read-site-page";
import { PLANNED_NAME } from "@/lib/test-support/site-brand-exemptions";
import { SITE_EMAIL } from "@/components/site-frame/site-frame-nav";
import { site } from "./lib/site";

const WEB = path.resolve(__dirname, "../..");
const pageHtml = (page: StaticSitePage): string =>
  readServedSitePage(page, { websiteId: undefined });

/** What the renderer does to a value placed in HTML (written out here on purpose). */
const escapeHtml = (v: string): string =>
  v
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

/** SA-1203 A1: the footer line occurs exactly once and equals footerLine(); it is removed, and the
 *  rest of the page is held to the old rule. */
function withoutFooterLine(html: string): string {
  const line = escapeHtml(siteFooterLine());
  expect(html.split(line)).toHaveLength(2);
  // C5: the home page's bridge line names the previous name on purpose (T10 pins it)
  return html
    .replace(line, "")
    .replace(/<p class="[^"]*bridge[^"]*" data-bridge>[\s\S]*?<\/p>/, "");
}

/** The visible text of a page: tags, scripts and styles removed. */
function visibleText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ");
}

describe("the brand file", () => {
  it("holds one name: the official name and the previous name equal it (owner 2026-12-18)", () => {
    expect(BRAND.name).toBe("RouteFlow");
    expect(BRAND.officialName).toBe(BRAND.name);
    expect(BRAND.formerly).toBe(BRAND.name);
  });
});

describe("the served pages", () => {
  it("lists twelve pages", () => {
    expect(STATIC_SITE_PAGE_NAMES).toHaveLength(12);
  });

  it.each([...STATIC_SITE_PAGE_NAMES])("%s shows the everyday name and no other", (page) => {
    const html = pageHtml(page);
    const text = visibleText(html);
    // SA-1203 A1: the footer line occurs once (withoutFooterLine asserts it); no page names a previous
    // or another name, in the footer line or anywhere else
    const rest = visibleText(withoutFooterLine(html));
    expect(rest).not.toMatch(/formerly/i);
    expect(text).toContain(BRAND.name);
    expect(html).toContain(`<meta property="og:site_name" content="${BRAND.name}">`);
    expect(text).not.toMatch(/formerly/i);
    expect(text).not.toMatch(PLANNED_NAME);
  });

  it.each([...STATIC_SITE_PAGE_NAMES])("%s links only the brand mailboxes", (page) => {
    const addresses = [...pageHtml(page).matchAll(/mailto:([^"?\s>]+)/g)].map((m) => m[1]);
    expect(addresses.length).toBeGreaterThan(0);
    for (const address of addresses) expect([BRAND.email, BRAND.securityEmail]).toContain(address);
  });

  it.each([...STATIC_SITE_PAGE_NAMES])(
    "%s prints the copyright line footerLine() builds",
    (page) => {
      const lines = [...pageHtml(page).matchAll(/©[^<]*/g)].map((m) => m[0]);
      expect(lines).toEqual([siteFooterLine()]);
      expect(lines[0]).toBe(`© 2026 ${BRAND.name}`);
    },
  );

  it("the home page structured data names officialName", () => {
    const raw = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(pageHtml("home"));
    if (!raw) throw new Error("home: no structured data found");
    const graph = (JSON.parse(raw[1]) as { "@graph": Array<Record<string, unknown>> })["@graph"];
    const org = graph.find((n) => n["@type"] === "Organization");
    if (!org) throw new Error("home: no Organization node");
    expect(org.name).toBe(BRAND.officialName);
  });
});

describe("the frame and the libs", () => {
  it("SITE_EMAIL and site read the brand file", () => {
    expect(SITE_EMAIL).toBe(BRAND.email);
    expect(site.name).toBe(BRAND.name);
    expect(site.email).toBe(BRAND.email);
  });

  it("the frame file types no name", () => {
    const frame = fs.readFileSync(path.join(WEB, "components/site-frame/SiteFrame.tsx"), "utf8");
    expect(frame).toContain("siteFooterLine");
    expect(frame).toContain("<span>{siteFooterLine()}</span>");
    expect(frame).not.toContain(BRAND.name);
    expect(frame).not.toContain(BRAND.formerly);
  });
});

describe("footerLine", () => {
  it("is the bare line today: the site has one name", () => {
    expect(siteFooterLine()).toBe(`© 2026 ${BRAND.name}`);
  });

  it("names the previous name when it is set and differs from the name", () => {
    expect(footerLine(2026, { ...BRAND, name: "Acme Next", formerly: BRAND.name })).toBe(
      `© 2026 Acme Next, formerly ${BRAND.name}`,
    );
  });

  it("is the bare line when the previous name equals the name or is empty", () => {
    const bare = `© 2026 ${BRAND.name}`;
    expect(footerLine(2026, { ...BRAND, formerly: BRAND.name })).toBe(bare);
    expect(footerLine(2026, { ...BRAND, formerly: "" })).toBe(bare);
  });
});
