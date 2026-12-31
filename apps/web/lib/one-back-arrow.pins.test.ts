/**
 * @jest-environment node
 */
// W-2538: the header carries the ONE back arrow of a dashboard page (`_components/HeaderBack`). A page that renders its
// own "back to the list" arrow shows two. Every other left arrow under app/(dashboard) is listed here with its reason.
import { readdirSync, readFileSync } from "fs";
import { join, relative } from "path";

const ROOT = join(__dirname, "..", "app", "(dashboard)");

/** file (relative to app/(dashboard)) → how many left arrows it may hold, and why each is not a back-to-list link. */
const ALLOWED: Record<string, { count: number; why: string }> = {
  "_components/HeaderBack.tsx": { count: 2, why: "the header control itself (link and fallback)" },
  "invoices/new/_components/ExistingOrderInvoiceFlow.tsx": {
    count: 1,
    why: "previous step of the create-invoice flow (onBack), same URL",
  },
  "invoices/new/_components/InvoiceBasisChooser.tsx": {
    count: 1,
    why: "back to the basis chooser step, same URL",
  },
  "products/[id]/CropModal.tsx": { count: 1, why: "'Back to crop' step inside a dialog" },
  "finance/statements/page.tsx": { count: 1, why: "'Scan another statement' resets the screen" },
  "finance/expenses/new/page.tsx": { count: 1, why: "'Back to single expense' toggles the form" },
};

/** The shapes a left "back" arrow takes: the icon, the character before a word, or a chevron inside a link. */
export function leftArrows(source: string): number {
  const code = source.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "");
  // the canonical names plus whatever this file imports them as
  const locals = (icon: RegExp) => {
    const names = new Set<string>();
    for (const [, list] of code.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']lucide-react["']/g))
      for (const spec of list!.split(",")) {
        const [imported = "", local = imported] = spec.trim().split(/\s+as\s+/);
        if (icon.test(imported)) names.add(local);
      }
    return names;
  };
  const tags = (names: Set<string>) => new RegExp(`<(?:${[...names].join("|")})\\b`, "g");
  const arrows = locals(/^(Lucide)?(ArrowLeft|MoveLeft|CircleArrowLeft|ArrowLeftCircle)(Icon)?$/);
  const chevrons = locals(/^(Lucide)?ChevronLeft(Icon)?$/).add("ChevronLeft");
  const icons = code.match(tags(arrows.add("ArrowLeft")))?.length ?? 0;
  const chars = code.match(/(?:←|&larr;)\s*[A-Za-z{]/g)?.length ?? 0;
  // a chevron is a pager until it sits in a link, or in a button that navigates
  const chevronLinks = (
    code.match(/<(Link|NextLink|a|button|Button)\b[\s\S]*?<\/\1>/g) ?? []
  ).filter(
    (el) =>
      tags(chevrons).test(el) &&
      (!/^<[bB]utton/.test(el) || /router\.(push|replace|back)|history\.back|href=/.test(el)),
  ).length;
  return icons + chars + chevronLinks;
}

function pages(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return pages(path);
    return e.name.endsWith(".tsx") && !e.name.includes(".test.") ? [path] : [];
  });
}

describe("one back arrow (W-2538)", () => {
  it("sees every shape a back link is written in", () => {
    expect(leftArrows('<Link href="/x">\n  <ArrowLeft className="h-4" /> X\n</Link>')).toBe(1);
    expect(leftArrows("<NextLink href={LIST}>\n  &larr; Rules\n</NextLink>")).toBe(1);
    expect(leftArrows("<button>\n  ← Back\n</button>")).toBe(1);
    expect(leftArrows('<Link href="/x"><ChevronLeft /> X</Link>')).toBe(1);
    const lucide = (names: string) => `import { ${names} } from "lucide-react";\n`;
    expect(leftArrows(lucide("ArrowLeft as Back") + "<Back />")).toBe(1);
    expect(
      leftArrows(lucide("ArrowLeftIcon, LucideArrowLeft") + "<ArrowLeftIcon /><LucideArrowLeft />"),
    ).toBe(2);
    expect(
      leftArrows(
        lucide("MoveLeft, CircleArrowLeft, ArrowLeftCircle as Up") +
          "<MoveLeft /><CircleArrowLeft /><Up />",
      ),
    ).toBe(3);
    expect(
      leftArrows(
        lucide("ChevronLeft as Prev") +
          '<Button onClick={() => router.push("/x")}><Prev /></Button>',
      ),
    ).toBe(1);
    expect(leftArrows("<Button onClick={() => setPage(1)}><ChevronLeft /></Button>")).toBe(0);
    expect(leftArrows("// ← old\n<button onClick={prev}><ChevronLeft /></button>")).toBe(0);
  });

  it("no dashboard page draws its own back arrow next to the header's", () => {
    const found: Record<string, number> = {};
    for (const path of pages(ROOT)) {
      const n = leftArrows(readFileSync(path, "utf8"));
      if (n > 0) found[relative(ROOT, path)] = n;
    }
    const allowed = Object.fromEntries(Object.entries(ALLOWED).map(([f, a]) => [f, a.count]));
    expect(found).toEqual(allowed);
  });
});
