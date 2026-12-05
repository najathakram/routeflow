/**
 * @jest-environment node
 *
 * Tailwind only emits the classes it finds in the files listed in `content`. `lib/` holds the status chips
 * (`invoice-status-display.tsx`), so a class that appears only there was never emitted: the customer-role
 * Paid ribbon (`bg-green-500` + white text) rendered white on transparent. This compiles the real config and
 * pins that a lib-only class reaches the CSS.
 */
import path from "node:path";
import postcss from "postcss";
import tailwindcss from "tailwindcss";
import type { Config } from "tailwindcss";
import config from "../tailwind.config";

const WEB_ROOT = path.resolve(__dirname, "..");

async function compile(): Promise<string> {
  const absolute: Config = {
    ...config,
    // content globs are relative to the cwd; anchor them to apps/web so the test does not depend on where jest runs
    content: (config.content as string[]).map((g) => path.resolve(WEB_ROOT, g).replace(/\\/g, "/")),
  };
  const result = await postcss([tailwindcss(absolute) as never]).process("@tailwind utilities;", {
    from: undefined,
  });
  return result.css;
}

describe("tailwind content globs", () => {
  it("scan ./lib, so a class used only in lib/ is emitted (customer Paid ribbon: bg-green-500)", async () => {
    const css = await compile();
    expect(css).toContain(".bg-green-500");
  });

  it("lists ./lib/** among the content globs", () => {
    expect(config.content as string[]).toEqual(
      expect.arrayContaining([expect.stringMatching(/^\.\/lib\//)]),
    );
  });
});
