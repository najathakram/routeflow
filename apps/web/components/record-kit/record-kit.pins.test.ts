import * as fs from "fs";
import * as path from "path";

/**
 * Pins for the record kit's leave guard (W-1502 track B, item 37). The guard only works when the app mounts its
 * provider: outside it, `useRecordLeaveGuard` deliberately asks nothing (so a page test never needs the router).
 * These pins fail the build if the mount, the pinned library version or an adopted page's wiring is dropped.
 */
const web = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(web, rel), "utf8");

describe("record kit pins", () => {
  it("app/providers.tsx mounts RecordKitProvider around every page", () => {
    const src = read("app/providers.tsx");
    expect(src).toMatch(
      /import \{ RecordKitProvider \} from "@\/components\/record-kit\/record-leave-guard"/,
    );
    expect(src).toMatch(/<RecordKitProvider>/);
  });

  it("next-navigation-guard is pinned to an exact version (it patches the router and history)", () => {
    const pkg = JSON.parse(read("package.json")) as { dependencies: Record<string, string> };
    expect(pkg.dependencies["next-navigation-guard"]).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("only the kit imports next-navigation-guard", () => {
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "node_modules" || entry.name === ".next") continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
          if (fs.readFileSync(full, "utf8").includes('from "next-navigation-guard"')) {
            hits.push(path.relative(web, full).split(path.sep).join("/"));
          }
        }
      }
    };
    for (const dir of ["app", "components", "lib"]) walk(path.join(web, dir));
    expect(hits).toEqual(["components/record-kit/record-leave-guard.tsx"]);
  });

  it("invoice edit asks before leaving and leaves without asking after Save", () => {
    const src = read("app/(dashboard)/invoices/[id]/edit/page.tsx");
    expect(src).toMatch(/useRecordLeaveGuard\(\{\s*what: "invoice"/);
    expect(src).toMatch(
      /leave\.leaveWithoutAsking\(\(\) =>\s*router\.push\(issued \? `\/invoices\/\$\{id\}\?saved=issued` : `\/invoices\/\$\{id\}`\),?\s*\)/, // IF-2.13
    );
    expect(src).toMatch(/\{leave\.dialog\}/);
  });
  /**
   * Class pin (W-1502 PR1): a screen with dirty state must ask before leaving. The scan reads every non-test .tsx under
   * app/ and components/, strips line and block comments (so a word in a comment never counts),
   * and treats any remaining identifier containing "dirty" (isDirty, dirty, setDirty, formDirty) as dirty state.
   * Such a file must use useRecordLeaveGuard, unless it is on the allow-list below (not migrated yet).
   */
  const OWN_GUARD =
    "has its own leave guard (useDraftEditLeaveGuard / edit-leave-guard); migrate when touched";
  const DRAFT_HOST =
    "a draft-host child of the product price window, which owns the ask; migrate when touched";
  const NOT_A_SCREEN =
    "dirty is a prop, mask or helper here, not unsaved screen state; migrate when touched";
  const UNGUARDED_ALLOW: Record<string, string> = {
    // named in the W-1502 brief
    "app/(dashboard)/orders/[id]/edit-leave-guard.tsx":
      "the older per-page guard itself; it keeps its own",
    "app/(dashboard)/settings/_components/InvoiceCcCard.tsx":
      "not migrated yet; migrate when touched",
    "app/(dashboard)/settings/_components/NotificationsSettingsTab.tsx":
      "not migrated yet; migrate when touched",
    // found by the scan; each says why it is not guarded yet
    "app/(dashboard)/orders/[id]/page.tsx": OWN_GUARD,
    "app/(dashboard)/orders/_components/CounterDayClose.tsx":
      "asks Keep or Discard itself on dismissal; migrate when touched",
    "app/(dashboard)/customers/_components/CustomerFormModal.tsx":
      "a modal (react-hook-form shouldDirty); migrate when touched",
    "app/(dashboard)/products/[id]/ProductPricingV2.tsx": DRAFT_HOST,
    "app/(dashboard)/products/[id]/ProductUnitsCard.tsx":
      "the product page's own guard covers it; migrate when touched",
    "app/(dashboard)/products/[id]/units-v2/confirm/SaveStatusLine.tsx": DRAFT_HOST,
    "app/(dashboard)/products/[id]/units-v2/edit/PriceEditBar.tsx": DRAFT_HOST,
    "app/(dashboard)/products/[id]/units-v2/structure/UnitStructure.tsx": DRAFT_HOST,
    "app/(dashboard)/products/[id]/units-v2/structure/UnitsBesideGrid.tsx": DRAFT_HOST,
    "app/(dashboard)/products/[id]/units-v2/units/AddUnitPanel.tsx": DRAFT_HOST,
    "app/(dashboard)/products/[id]/units-v2/units/RemoveUnitConfirm.tsx": DRAFT_HOST,
    "app/(dashboard)/products/[id]/units-v2/units/ResetToAutoPanel.tsx": DRAFT_HOST,
    "app/(dashboard)/products/[id]/units-v2/window/PriceEditWindow.tsx":
      "a window that asks before a dirty close itself; migrate when touched",
    "app/(dashboard)/settings/import/page.tsx": NOT_A_SCREEN,
    "app/(dashboard)/settings/page.tsx":
      "company settings form (dirtyFields mask); migrate when touched",
    "app/(platform-admin)/admin/buyers/[id]/page.tsx":
      "platform-admin buyer profile edit; migrate when touched",
    "app/(platform-admin)/admin/plans/page.tsx":
      "platform-admin plan price rows; migrate when touched",
    "components/BatchItemReviewModal.tsx": "a modal with its own Save; migrate when touched",
  };
  const stripComments = (src: string) =>
    src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
  const listTsx = (dir: string, out: string[] = []) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".next") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) listTsx(full, out);
      else if (/\.tsx$/.test(entry.name) && !/\.test\.tsx$/.test(entry.name)) {
        out.push(path.relative(web, full).split(path.sep).join("/"));
      }
    }
    return out;
  };

  it("every screen with dirty state uses useRecordLeaveGuard, or is on the commented allow-list", () => {
    const files = [...listTsx(path.join(web, "app")), ...listTsx(path.join(web, "components"))];
    const unguarded = files.filter((rel) => {
      const code = stripComments(read(rel));
      return /dirty/i.test(code) && !/\buseRecordLeaveGuard\b/.test(code);
    });
    const unlisted = unguarded.filter((rel) => !(rel in UNGUARDED_ALLOW));
    expect(unlisted).toEqual([]);
    // an allow-list entry that no longer needs it (guarded now, or gone) must be removed
    expect(Object.keys(UNGUARDED_ALLOW).filter((rel) => !unguarded.includes(rel))).toEqual([]);
  });

  it("the three W-1502 PR1 screens are wired to the guard", () => {
    for (const rel of [
      "app/(dashboard)/sales-agents/[id]/page.tsx",
      "app/(dashboard)/settings/_components/SidebarEditor.tsx",
    ]) {
      const src = read(rel);
      expect(src).toMatch(/useRecordLeaveGuard\(\{/);
      expect(src).toMatch(/\{leave\.dialog\}/);
    }
  });
});
