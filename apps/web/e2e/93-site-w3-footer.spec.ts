/**
 * W-1265, project "site-waves": the footer keeps every link at phone width (owner, 11-28: the links stay
 * in the footer, visible and laid out well at 390, never moved into the menu).
 *   F1  at 390x844, every link in footer.site-footer is shown, at least 44px tall, inside the window,
 *       and no two links overlap, on the ready-made pages and on the React pages that wear the frame
 *   F2  the links a phone visitor used to lose (Contact, About us, Start free trial, the email) are there
 * Signed out, desktop Chrome, against a running stack (baseURL as in the other site specs). Each test gathers
 * every problem and asserts once; a sweep that finds no links throws (L-202). No sleeps.
 */
import { test, expect, type Page } from "@playwright/test";
import { blockAnalytics } from "./helpers/site-proof";

test.beforeEach(async ({ context }) => {
  await blockAnalytics(context);
});

const PHONE = { width: 390, height: 844 };
// Ready-made pages (public/site) and React pages that wear the site frame (SiteFrame.tsx).
const ROUTES = ["/", "/pricing", "/product", "/company", "/contact", "/privacy", "/login"];
const MIN_TAP = 44;

interface LinkBox {
  text: string;
  shown: boolean;
  x: number;
  y: number;
  w: number;
  h: number;
}

async function footerLinks(page: Page): Promise<LinkBox[]> {
  const footer = page.locator("footer.site-footer");
  await footer.scrollIntoViewIfNeeded();
  return footer.locator("a").evaluateAll((els) =>
    els.map((el) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      let shown = r.width > 0 && r.height > 0 && s.visibility !== "hidden";
      for (let a: Element | null = el; a && shown; a = a.parentElement) {
        if (getComputedStyle(a).display === "none") shown = false;
      }
      return {
        text: (el.textContent ?? "").replace(/\s+/g, " ").trim(),
        shown,
        x: r.left,
        y: r.top + window.scrollY,
        w: r.width,
        h: r.height,
      };
    }),
  );
}

const overlaps = (a: LinkBox, b: LinkBox) =>
  a.x < b.x + b.w - 0.5 && b.x < a.x + a.w - 0.5 && a.y < b.y + b.h - 0.5 && b.y < a.y + a.h - 0.5;

test.describe("W-1265 F1: every footer link is shown and tappable at 390", () => {
  test.use({ viewport: PHONE });

  for (const route of ROUTES) {
    test(`F1 ${route}`, async ({ page }) => {
      await page.goto(route);
      const links = await footerLinks(page);
      expect(links.length, `${route}: the sweep found no footer links`).toBeGreaterThan(10);
      const problems: string[] = [];
      for (const l of links) {
        if (!l.shown) {
          problems.push(`"${l.text}" is hidden`);
          continue;
        }
        if (l.h < MIN_TAP) problems.push(`"${l.text}" is ${Math.round(l.h)}px tall`);
        if (l.x < 0 || l.x + l.w > PHONE.width + 0.5) {
          problems.push(
            `"${l.text}" runs outside the window (${Math.round(l.x)}..${Math.round(l.x + l.w)})`,
          );
        }
      }
      const shown = links.filter((l) => l.shown);
      for (let i = 0; i < shown.length; i++) {
        for (let j = i + 1; j < shown.length; j++) {
          if (overlaps(shown[i], shown[j])) {
            problems.push(`"${shown[i].text}" overlaps "${shown[j].text}"`);
          }
        }
      }
      expect(problems, `${route} at 390`).toEqual([]);
    });
  }
});

test.describe("W-1265 F2: the links a phone visitor used to lose are in the footer", () => {
  test.use({ viewport: PHONE });

  test("F2 home", async ({ page }) => {
    await page.goto("/");
    const footer = page.locator("footer.site-footer");
    for (const name of ["Contact", "About us", "Start free trial", "Product", "Pricing"]) {
      await expect(footer.getByRole("link", { name, exact: true }), name).toBeVisible();
    }
    await expect(footer.locator('a[href^="mailto:"]')).toBeVisible();
  });
});
