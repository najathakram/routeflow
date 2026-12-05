/**
 * @jest-environment node
 *
 * Tailwind only emits the classes it finds in the files listed in `content`. `lib/` holds the status chips
 * (`invoice-status-display.tsx`), so a class that appears only there was never emitted: the customer-role
 * Paid ribbon (green background + white text) rendered white on transparent. This compiles the real config and
 * pins that a lib-only class reaches the CSS, and that lib test files are not scanned.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import postcss from "postcss";
import tailwindcss from "tailwindcss";
import type { Config } from "tailwindcss";
import config from "../tailwind.config";

const WEB_ROOT = path.resolve(__dirname, "..");

// Built from parts so this file never contains the class as one token: it cannot satisfy the check by itself.
const PAID_BG = ["bg", "green", "500"].join("-");

async function compile(): Promise<string> {
  const absolute: Config = {
    ...config,
    // content globs are relative to the cwd; anchor them to apps/web so the test does not depend on where jest runs
    content: (config.content as string[]).map((g) => {
      const negated = g.startsWith("!");
      const abs = path.resolve(WEB_ROOT, negated ? g.slice(1) : g).replace(/\\/g, "/");
      return negated ? `!${abs}` : abs;
    }),
  };
  const result = await postcss([tailwindcss(absolute) as never]).process("@tailwind utilities;", {
    from: undefined,
  });
  return result.css;
}

describe("tailwind content globs", () => {
  it("the Paid ribbon class is in lib source (so the next check is about lib, not this file)", () => {
    const src = readFileSync(path.join(WEB_ROOT, "lib", "invoice-status-display.tsx"), "utf8");
    expect(src).toContain(PAID_BG);
  });

  it("emit a class that appears only in lib source (customer Paid ribbon)", async () => {
    const css = await compile();
    expect(css).toContain(`.${PAID_BG}`);
  });

  it("do not scan lib test files: no junk rule from a test's regex or literals", async () => {
    const css = await compile();
    expect(css).not.toContain(".bg-\\[a-z\\]");
    expect(config.content as string[]).toContain("!./lib/**/*.test.*");
  });
});
