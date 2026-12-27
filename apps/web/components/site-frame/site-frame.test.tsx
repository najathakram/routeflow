import { createHash } from "crypto";
import fs from "fs";
import path from "path";
import postcss from "postcss";
import { fireEvent, render } from "@testing-library/react";
import { BRAND, loadPalette, loadSitePalette, paletteCss } from "@routeflow/types/brand";
import NotFound from "@/app/not-found";
import { AuthShell } from "@/components/auth/AuthShell";
import { SiteFrame } from "./SiteFrame";
import REACHING_RULES from "./fixtures/app-pages-site-rules.json";
import { FOOTER_COLUMNS, MENU_LINKS, NAV_LINKS } from "./site-frame-nav";
import { readServedSitePage } from "@/lib/read-site-page";
import { BUYER_PRESENCE_COOKIE, OP_PRESENCE_COOKIE } from "@/lib/presence-cookies";

// The React pages that wear the site frame (Privacy, Terms, sign-in, sign-up, 404) must say the
// same thing as the ready-made pages about where things are: same header links, same phone menu,
// same footer columns. The ready-made page is the reference; this fails when either side moves.

const reference = readServedSitePage("contact", { websiteId: undefined });

const pairs = (html: string) =>
  [...html.matchAll(/<a\b[^>]*href="([^"]*)"[^>]*>([^<]*)<\/a>/g)].map(
    (m) => [m[1], m[2]] as [string, string],
  );
const section = (html: string, open: string, close: string) => {
  const start = html.indexOf(open);
  return html.slice(start, html.indexOf(close, start));
};

describe("SiteFrame matches the ready-made pages", () => {
  it("header links", () => {
    const ref = pairs(section(reference, '<ul class="nav-links">', "</ul>"));
    expect(NAV_LINKS.map((l) => [l.href, l.label])).toEqual(ref);
  });

  it("phone menu links, before Sign in and the trial button", () => {
    const ref = pairs(section(reference, 'id="mobile-menu"', "data-signin")).filter(
      ([href]) => href !== "/login",
    );
    expect(MENU_LINKS.map((l) => [l.href, l.label])).toEqual(ref);
  });

  it("footer columns", () => {
    const foot = section(reference, '<footer class="site-footer">', "foot-bottom");
    const columns = [...foot.matchAll(/<h2>([^<]*)<\/h2><ul>(.*?)<\/ul>/g)];
    const ref = columns
      .filter((m) => m[1] !== "Account")
      .map((m) => ({ title: m[1], links: pairs(m[2]) }));
    expect(
      FOOTER_COLUMNS.map((c) => ({ title: c.title, links: c.links.map((l) => [l.href, l.label]) })),
    ).toEqual(ref);
  });

  it("carries the same account links, email and legal links", () => {
    const { container } = render(<SiteFrame>x</SiteFrame>);
    const hrefs = Array.from(container.querySelectorAll("footer a")).map((a) =>
      a.getAttribute("href"),
    );
    for (const href of ["/signup", "/login", "/buyer/login", "/privacy", "/terms"]) {
      expect(hrefs).toContain(href);
      expect(reference).toContain(`href="${href}"`);
    }
    expect(hrefs).toContain(`mailto:${BRAND.email}`);
  });
});

describe("SiteFrame header", () => {
  afterEach(() => {
    document.cookie = `${OP_PRESENCE_COOKIE}=; max-age=0; path=/`;
    document.cookie = `${BUYER_PRESENCE_COOKIE}=; max-age=0; path=/`;
  });

  it("shows Sign in, going to /login, when nobody is signed in", () => {
    const { container } = render(<SiteFrame>x</SiteFrame>);
    const link = container.querySelector("a.nav-signin") as HTMLAnchorElement;
    expect(link.textContent).toBe("Sign in");
    expect(link.getAttribute("href")).toBe("/login");
  });

  it("shows Open dashboard when a presence cookie exists: operator, then buyer", () => {
    document.cookie = `${OP_PRESENCE_COOKIE}=1; path=/`;
    const op = render(<SiteFrame>x</SiteFrame>).container;
    expect(op.querySelector("a.nav-signin")?.textContent).toBe("Open dashboard");
    expect(op.querySelector("a.nav-signin")?.getAttribute("href")).toBe("/dashboard");
    document.cookie = `${OP_PRESENCE_COOKIE}=; max-age=0; path=/`;
    document.cookie = `${BUYER_PRESENCE_COOKIE}=1; path=/`;
    const buyer = render(<SiteFrame>x</SiteFrame>).container;
    expect(buyer.querySelectorAll("a.nav-signin")[0]?.getAttribute("href")).toBe("/buyer/portal");
  });

  it("opens the phone menu with the button", () => {
    const { container } = render(<SiteFrame>x</SiteFrame>);
    const button = container.querySelector("button.menu-btn") as HTMLButtonElement;
    const menu = container.querySelector("#mobile-menu") as HTMLElement;
    expect(button.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(button);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(menu.className).toContain("open");
    expect(document.body.classList.contains("menu-open")).toBe(true);
    menu.querySelector("a")!.focus();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(button);
  });
});

describe("SiteFrame carries the palette", () => {
  it("renders exactly one brand-tokens style, with the site's palette, beside the stylesheet links", () => {
    const { container } = render(<SiteFrame>x</SiteFrame>);
    const styles = container.querySelectorAll("style#brand-tokens");
    expect(styles).toHaveLength(1);
    expect(styles[0]?.textContent).toBe(paletteCss(loadSitePalette()));
    expect(container.querySelector('link[href="/site/graphics/rf-graphics.css"]')).not.toBeNull();
  });
});

// Owner 12-21: the website's look is for the marketing pages only. Sign-in, sign-up, password and 404
// share its header, footer and site.css, so a website restyle reaches them unless `.rf-frame--app`
// (site-frame.css) answers it.
describe("the website's look stays off the app's own pages", () => {
  const WEB = path.join(__dirname, "..", "..");
  const css = (f: string) => postcss.parse(fs.readFileSync(path.join(WEB, f), "utf8"));
  // Every plain element an auth form can hold, so the bare-element rules count as reaching it.
  const body = (
    <>
      <h2>x</h2>
      <h3>x</h3>
      <p>
        <b>x</b> <strong>x</strong> <a href="mailto:x@example.com">x</a>
      </p>
      <ul>
        <li>x</li>
      </ul>
      <button>x</button>
    </>
  );
  const pages: [string, React.ReactElement][] = [
    ["404", <NotFound key="404" />],
    [
      "sign-in family",
      <AuthShell key="auth" audience="distributor" kicker="k" title="t">
        {body}
      </AuthShell>,
    ],
  ];

  it.each(pages)("%s wears the app palette, type class and footer line", (_name, page) => {
    const { container } = render(page);
    expect(container.querySelector(".rf-frame--app")).not.toBeNull();
    expect(container.querySelector("style#brand-tokens")?.textContent).toBe(
      paletteCss(loadPalette()),
    );
    expect(container.querySelector(".foot-about")?.textContent).toBe(
      "We make wholesalers’ lives easier.",
    );
  });

  it("only the marketing layout wears the site surface", () => {
    const uses = ["app", "components"].flatMap((dir) =>
      (fs.readdirSync(path.join(WEB, dir), { recursive: true }) as string[])
        .map((f) => `${dir}/${f.replace(/\\/g, "/")}`)
        .filter((f) => f.endsWith(".tsx") && !f.endsWith(".test.tsx"))
        .flatMap((f) =>
          [
            ...fs.readFileSync(path.join(WEB, f), "utf8").matchAll(/<SiteFrame(?=[\s>])[^>]*>/g),
          ].map((m) => `${f} ${m[0].includes('surface="app"') ? "app" : "site"}`),
        ),
    );
    expect(uses.sort()).toEqual([
      "app/(marketing)/layout.tsx site",
      "app/not-found.tsx app",
      "components/auth/AuthShell.tsx app",
    ]);
  });

  /** "media selector" -> the rule's body, for each website rule that matches something on those pages. */
  function reachingRules(): Record<string, string> {
    for (const [, page] of pages) {
      const { container } = render(page);
      fireEvent.click(container.querySelector("button.menu-btn")!);
    }
    const reaches = (selector: string) => {
      const plain = selector.replace(/::?(before|after|hover|active|focus-visible|focus)\b/g, "");
      return document.querySelector(plain || "*") !== null;
    };
    const out: Record<string, string> = {};
    const tokens: Record<string, string> = {};
    for (const file of ["public/site/graphics/rf-graphics.css", "public/site/css/site.css"]) {
      css(file).walkRules((rule) => {
        const at = rule.parent?.type === "atrule" ? (rule.parent as postcss.AtRule) : null;
        const media = at ? `@${at.name} ${at.params} ` : "";
        if (rule.selector === ":root") {
          rule.walkDecls((d) => void (tokens[`${media}${d.prop}`] = d.value));
          return;
        }
        for (const sel of rule.selectors.filter(reaches)) {
          const key = `${media}${sel}`;
          out[key] = `${out[key] ?? ""}${rule.nodes.map(String).join(";")}`;
        }
      });
    }
    // The tokens those rules and the pages' own sheets read, followed to the end of the chain.
    const own = ["components/site-frame/site-frame.css", "components/auth/auth-shell.css"];
    const queue = [...Object.values(out), ...own.map((f) => css(f).toString())];
    for (let text = queue.pop(); text !== undefined; text = queue.pop()) {
      for (const [, name] of text.matchAll(/var\(\s*(--[\w-]+)/g)) {
        for (const key of Object.keys(tokens).filter((k) => k.endsWith(` ${name}`) || k === name)) {
          if (key in out) continue;
          out[key] = tokens[key];
          queue.push(tokens[key]);
        }
      }
    }
    return out;
  }

  it("every website rule that reaches them is one site-frame.css has answered", () => {
    const now = Object.fromEntries(
      Object.entries(reachingRules()).map(([key, text]) => [
        key,
        createHash("sha256").update(text.replace(/\s+/g, "")).digest("hex").slice(0, 8),
      ]),
    );
    // Red here: a website rule that sign-in and the 404 share has changed. Put the old value under
    // .rf-frame--app in site-frame.css, compare both pages with master, then update the fixture.
    expect(now).toEqual(REACHING_RULES);
  });
});
