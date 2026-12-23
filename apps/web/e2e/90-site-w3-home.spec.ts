/**
 * Wave 3, lane 2.3-home (the home page), project "site-waves": T20 (home's 11 bands hold the white, bone or the panel blue role at
 * 1440x900 and 390x844) and T15 (every opaque background covering a quarter of the window is white, bone or the panel blue;
 * a picture panel marked data-job is the one exception), and the first screen is whole on short windows.
 * The home page opens with the sketch's story section (one wheel and one order, scrubbed), then stores, counter, delivery,
 * the sell and use-case sections, the founder, pricing, the questions and the closing band. The T47 tests of the removed
 * problem section (its picture frame and the hand-over of its big line) went with that section.
 * The three colours are read from the page's own token style (--brand-white, --brand-bone, --rf-panel), never typed.
 * Each test gathers every problem and asserts once; a sweep that finds nothing throws (L-202); nothing sleeps.
 */
import { test, expect, type Page } from "@playwright/test";
import { blockAnalytics, frames, nonEmpty } from "./helpers/site-proof";

test.beforeEach(async ({ context }) => {
  await blockAnalytics(context);
});

const SCREENS = [
  { w: 1440, h: 900 },
  { w: 390, h: 844 },
] as const;

type Role = "white" | "bone" | "panel";
type Colours = Record<Role, string>;

/** The band table of ux-spec section 5, Home: selector -> the role its background holds. 11 rows. */
const BANDS: ReadonlyArray<readonly [string, Role]> = [
  ["#story", "white"],
  ["#stores", "white"],
  ["#counter", "bone"],
  ["#delivery", "white"],
  ["#sell", "bone"],
  ["#use-cases", "white"],
  ["#founder", "white"],
  ["#pricing", "bone"],
  ["#faq", "white"],
  ["#start", "panel"],
  ["footer.site-footer", "bone"],
];

/** App-picture frames: a phone's body is the device, not a band (listed, so an exemption is never silent). */
const FRAME_EXEMPT = [] as readonly string[];

async function open(page: Page, w: number, h: number): Promise<void> {
  await page.setViewportSize({ width: w, height: h });
  await page.goto("/", { waitUntil: "load" });
  await page.evaluate(() => document.fonts.ready);
}

/** The three roles as the page's token style defines them, as the rgb() strings the browser computes. */
async function roles(page: Page): Promise<Colours> {
  return page.evaluate(() => {
    const cs = getComputedStyle(document.documentElement);
    const rgb = (key: string): string => {
      const v = cs.getPropertyValue(key).trim();
      const m = /^#([0-9a-f]{6})$/i.exec(v);
      if (!m) throw new Error(`${key} is not a hex colour in the page's token style: "${v}"`);
      const n = parseInt(m[1] as string, 16);
      return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
    };
    return { white: rgb("--brand-white"), bone: rgb("--brand-bone"), panel: rgb("--rf-panel") };
  });
}

// ─── T20 ────────────────────────────────────────────────────────────────────

for (const { w, h } of SCREENS) {
  test(`T20 home's 11 bands hold their role @${w}x${h}`, async ({ page }) => {
    test.setTimeout(120_000);
    await open(page, w, h);
    const want = await roles(page);
    const seen = await page.evaluate(
      (rows) => {
        return rows.map(([sel, role]) => {
          const el = document.querySelector(sel);
          if (!el) return { sel, role, found: false, shown: false, bg: "" };
          const cs = getComputedStyle(el);
          const r = el.getBoundingClientRect();
          return {
            sel,
            role,
            found: true,
            shown: cs.display !== "none" && r.height > 0,
            bg: cs.backgroundColor,
          };
        });
      },
      BANDS as unknown as Array<[string, Role]>,
    );

    const problems: string[] = [];
    for (const row of seen) {
      if (!row.found) problems.push(`${row.sel}: not on the page`);
      else if (!row.shown) problems.push(`${row.sel}: not shown`);
      else if (row.shown && row.bg !== want[row.role as Role])
        problems.push(`${row.sel}: want ${row.role} ${want[row.role as Role]}, got ${row.bg}`);
    }
    expect(
      nonEmpty(
        seen.filter((r) => r.shown),
        "home bands",
      ).length,
    ).toBeGreaterThanOrEqual(11);
    expect(seen).toHaveLength(11);
    expect(problems).toEqual([]);
  });
}

// ─── The first screen ───────────────────────────────────────────────────────

for (const { w, h } of [
  { w: 1366, h: 657 },
  { w: 1280, h: 585 },
  { w: 390, h: 844 },
]) {
  test(`the first screen shows its label, headline, button and three facts whole @${w}x${h}`, async ({
    page,
  }) => {
    await open(page, w, h);
    await expect(page.locator("html")).toHaveClass(/js-motion/);
    await frames(page, 2);
    const parts = await page.evaluate(() => {
      const top = document.querySelector(".site-header")!.getBoundingClientRect().bottom;
      const cap = document.querySelector(".stx-cap[data-first]")!;
      return Array.from(cap.querySelectorAll(".kick,h1,.sub,.btn,.does li"), (el) => {
        const r = el.getBoundingClientRect();
        const whole = r.height > 0 && r.top >= top && r.bottom <= window.innerHeight;
        return { text: el.textContent?.trim(), top: r.top - top, bottom: r.bottom, whole };
      });
    });
    expect(parts).toHaveLength(7);
    expect(parts.filter((p) => !p.whole)).toEqual([]);
  });
}

for (const { w, h } of [
  { w: 390, h: 657 },
  { w: 479, h: 600 },
  { w: 320, h: 800 },
  { w: 390, h: 844 },
]) {
  test(`with text at 150% the facts stay under the link and Skip stays off the button @${w}x${h}`, async ({
    page,
  }) => {
    await open(page, w, h);
    await expect(page.locator("html")).toHaveClass(/js-motion/);
    const box = await page.evaluate(() => {
      const cap = document.querySelector(".stx-cap[data-first]")!;
      const sized = Array.from(cap.querySelectorAll<HTMLElement>("*"), (el) => {
        const cs = getComputedStyle(el);
        return { el, size: parseFloat(cs.fontSize), line: parseFloat(cs.lineHeight) };
      });
      for (const { el, size, line } of sized) {
        el.style.fontSize = `${size * 1.5}px`;
        if (line) el.style.lineHeight = `${line * 1.5}px`;
      }
      const at = (sel: string) => cap.querySelector(sel)!.getBoundingClientRect();
      const skip = document.querySelector(".stx-skip")!.getBoundingClientRect();
      const steps = document.querySelector(".stx-steps")!.getBoundingClientRect();
      return {
        skip: skip.bottom,
        steps: steps.top,
        buttonTop: at(".btn").top,
        button: at(".btn").bottom,
        link: at(".hx-more").bottom,
        facts: at(".does").top,
      };
    });
    expect(box.link).toBeGreaterThan(box.button);
    expect(box.facts).toBeGreaterThanOrEqual(box.link - 0.5);
    expect(box.skip).toBeLessThanOrEqual(box.buttonTop);
    // the step row runs along the bottom, so Skip is never on it, whichever step shows
    expect(box.skip).toBeLessThanOrEqual(box.steps);
  });
}

test("on a phone the header's Pricing link reads on the dark closing band", async ({ page }) => {
  await open(page, 390, 844);
  // the page grows as its pinned scenes are set up, so go to the band until the header is over it
  await expect(async () => {
    await page.evaluate(() => {
      const top =
        document.querySelector("section.end")!.getBoundingClientRect().top + window.scrollY;
      window.scrollTo({ top: top + 80, behavior: "instant" });
    });
    await expect(page.locator(".site-header")).toHaveClass(/on-dark/, { timeout: 500 });
  }).toPass({ timeout: 10_000 });
  const price = page.locator(".site-header .nav-price");
  await expect(price).toBeVisible();
  const want = await page.evaluate(() => {
    const probe = document.querySelector(".site-header")!.appendChild(document.createElement("i"));
    probe.style.color = "var(--rf-on-panel-2)";
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
  await expect(price).toHaveCSS("color", want);
});

// ─── T15 ────────────────────────────────────────────────────────────────────

for (const { w, h } of SCREENS) {
  test(`T15 every opaque background of a quarter of the window is white, bone or the panel blue @${w}x${h}`, async ({
    page,
  }) => {
    test.setTimeout(240_000);
    await open(page, w, h);
    const want = await roles(page);
    const allowed = Object.values(want);
    const bad = new Set<string>();
    let big = 0;
    for (let y = 0, guard = 0; guard < 80; guard++) {
      await page.evaluate((top) => window.scrollTo(0, top), y);
      await frames(page, 2);
      const found = await page.evaluate(
        ({ ok, exempt }) => {
          const vw = window.innerWidth;
          const vh = window.innerHeight;
          const out: { count: number; bad: string[]; max: number } = { count: 0, bad: [], max: 0 };
          for (const el of Array.from(document.querySelectorAll("body *"))) {
            const cs = getComputedStyle(el);
            if (cs.display === "none" || cs.visibility === "hidden") continue;
            const r = el.getBoundingClientRect();
            const share =
              (Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0)) *
                Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0))) /
              (vw * vh);
            if (share < 0.25) continue;
            const m = /^rgba?\(([^)]+)\)$/.exec(cs.backgroundColor);
            const parts = m ? (m[1] as string).split(",").map((v) => parseFloat(v)) : [];
            const alpha = parts.length === 4 ? (parts[3] as number) : 1;
            const gradient = /gradient/.test(cs.backgroundImage);
            const opaque = (m !== null && alpha > 0.95) || gradient;
            if (!opaque) continue;
            if (exempt.some((s) => el.closest(s))) continue;
            // a picture panel may wear its kind of work's tint, and only that colour (owner, 2026-12-22)
            if (el.matches(".sc-ill[data-job]")) {
              const probe = el.appendChild(document.createElement("i"));
              probe.style.backgroundColor = "var(--rf-job-bg)";
              const tint = getComputedStyle(probe).backgroundColor;
              probe.remove();
              if (cs.backgroundColor === tint) continue;
            }
            out.count++;
            out.max = Math.max(out.max, share);
            const rgb = m ? `rgb(${parts.slice(0, 3).join(", ")})` : cs.backgroundColor;
            if (gradient || !ok.includes(rgb)) {
              const id = el.id ? `#${el.id}` : "";
              out.bad.push(
                `${el.tagName.toLowerCase()}${id}.${String(el.className).split(" ")[0]} ${gradient ? "gradient" : rgb}`,
              );
            }
          }
          return out;
        },
        { ok: allowed, exempt: [...FRAME_EXEMPT] },
      );
      big += found.count;
      for (const b of found.bad) bad.add(`y=${y}: ${b}`);
      const total = await page.evaluate(() => document.documentElement.scrollHeight);
      if (y + h >= total) break;
      y += Math.round(h * 0.8);
    }
    expect(big, "no opaque background of a quarter of the window was found").toBeGreaterThan(0);
    expect([...bad]).toEqual([]);
  });
}
