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
   * app/ and components/, strips comments AND string/template text (only identifiers in code count; a `${...}` inside a
   * template stays, it is code), and treats any remaining identifier containing "dirty" (isDirty, dirty, setDirty,
   * formDirty) as dirty state. Such a file must use useRecordLeaveGuard or useDraftEditLeaveGuard (the product Details
   * form's guard), unless it is on the allow-list below. Every allow-list reason must be true: "unguarded: ..., tracked
   * W-1502 PR3" is a real gap; the others say why the file holds no unsaved screen state or already has its own guard.
   */
  const GUARD = /\b(useRecordLeaveGuard|useDraftEditLeaveGuard)\b/;
  const stripNonCode = (src: string) =>
    src.replace(
      /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`/g,
      (m) => {
        if (m.startsWith("/")) return "";
        if (m.startsWith("`")) return (m.match(/\$\{[^}]*\}/g) ?? []).join(" ");
        return '""';
      },
    );
  const hasDirtyState = (src: string) => /dirty/i.test(stripNonCode(src));
  const isGuarded = (src: string) => GUARD.test(stripNonCode(src));

  const UNGUARDED = (why: string) => `unguarded: ${why}, tracked W-1502 PR3`;
  const PRICE_DRAFT_READER =
    "reads the price draft's dirty flag to disable or label a control; the edit is held elsewhere, so nothing to guard here";
  const UNGUARDED_ALLOW: Record<string, string> = {
    "app/(dashboard)/orders/[id]/page.tsx":
      "guarded by its own useOrderEditLeaveGuard (edit-leave-guard.tsx), not the kit",
    "app/(platform-admin)/admin/tenants/[id]/page.tsx":
      "guarded by its own Setup leave guard: changeTab refuses to leave Setup while changes are staged (W-1954 A2c), not the kit",
    "app/(platform-admin)/admin/tenants/[id]/_setup/SetupTab.tsx":
      "guarded by its own Setup leave guard: beforeunload while changes are staged, and the tab strip and See History refuse in place (W-1954 A2c), not the kit",
    "components/invoices/ChangeCustomerDialog.tsx":
      "the Customer card only reads the edit page's dirty flag (that page holds the useRecordLeaveGuard) to disable Change; it keeps no unsaved state",
    "app/(dashboard)/settings/_components/InvoiceCcCard.tsx": UNGUARDED(
      "draft CC rows and the automatic-sends choice are lost to a link or tab close",
    ),
    "app/(dashboard)/settings/_components/NotificationsSettingsTab.tsx": UNGUARDED(
      "edited notification settings are lost to a link or tab close",
    ),
    "app/(dashboard)/orders/_components/CounterDayClose.tsx": UNGUARDED(
      "asks Keep or Discard when the modal is dismissed, but not for a link, Back or a tab close",
    ),
    "app/(dashboard)/customers/_components/CustomerFormModal.tsx":
      "passes shouldDirty to setValue but never reads dirty state; no guard decision lives here",
    "app/(dashboard)/products/[id]/ProductPricingV2.tsx": PRICE_DRAFT_READER,
    "app/(dashboard)/products/[id]/ProductUnitsCard.tsx": UNGUARDED(
      "each unit row keeps its own Draft state, which the products page guard (editDraft only) does not watch",
    ),
    "app/(dashboard)/products/[id]/units-v2/confirm/SaveStatusLine.tsx": PRICE_DRAFT_READER,
    "app/(dashboard)/products/[id]/units-v2/edit/PriceEditBar.tsx": PRICE_DRAFT_READER,
    "app/(dashboard)/products/[id]/units-v2/structure/UnitStructure.tsx": PRICE_DRAFT_READER,
    "app/(dashboard)/products/[id]/units-v2/structure/UnitsBesideGrid.tsx": UNGUARDED(
      "per-row unit Name/Contains draft in UnitNameRow",
    ),
    "app/(dashboard)/products/[id]/units-v2/units/AddUnitPanel.tsx": PRICE_DRAFT_READER,
    "app/(dashboard)/products/[id]/units-v2/units/RemoveUnitConfirm.tsx": PRICE_DRAFT_READER,
    "app/(dashboard)/products/[id]/units-v2/units/ResetToAutoPanel.tsx": PRICE_DRAFT_READER,
    "app/(dashboard)/products/[id]/units-v2/window/PriceEditWindow.tsx": UNGUARDED(
      "asks before a dirty close of the window, but not for a link, Back or a tab close",
    ),
    "app/(dashboard)/settings/import/page.tsx": UNGUARDED(
      "per-row numbering drafts (prefix, next number, padding) are lost to a link or tab close",
    ),
    "app/(dashboard)/settings/page.tsx": UNGUARDED(
      "the company settings form (react-hook-form dirtyFields) is lost to a link or tab close",
    ),
    "app/(platform-admin)/admin/buyers/[id]/page.tsx": UNGUARDED(
      "the buyer profile edit is lost to a link or tab close",
    ),
    "app/(platform-admin)/admin/plans/page.tsx": UNGUARDED(
      "edited plan price rows are lost to a link or tab close",
    ),
    "components/BatchItemReviewModal.tsx": UNGUARDED(
      "edited batch lines and supplier in the modal are lost to a link or tab close",
    ),
  };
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

  it("every screen with dirty state is guarded (useRecordLeaveGuard or useDraftEditLeaveGuard), or on the allow-list", () => {
    const files = [...listTsx(path.join(web, "app")), ...listTsx(path.join(web, "components"))];
    const unguarded = files.filter((rel) => {
      const src = read(rel);
      return hasDirtyState(src) && !isGuarded(src);
    });
    const unlisted = unguarded.filter((rel) => !(rel in UNGUARDED_ALLOW));
    expect(unlisted).toEqual([]);
    // an allow-list entry that no longer needs it (guarded now, or gone) must be removed
    expect(Object.keys(UNGUARDED_ALLOW).filter((rel) => !unguarded.includes(rel))).toEqual([]);
  });

  it("every allow-list reason is specific: a named gap tracked at W-1502 PR3, or why no guard is needed", () => {
    for (const [rel, why] of Object.entries(UNGUARDED_ALLOW)) {
      expect({ rel, vague: /migrate when touched/i.test(why) || why.length < 40 }).toEqual({
        rel,
        vague: false,
      });
      if (why.startsWith("unguarded:")) expect(why).toMatch(/, tracked W-1502 PR3$/);
    }
  });

  it("the scan counts identifiers only, and either guard hook", () => {
    // a word in a comment or in string and template text is not dirty state
    expect(hasDirtyState("// dirty\n/* isDirty */ const a = \"dirty\"; const b = 'dirty';")).toBe(
      false,
    );
    expect(hasDirtyState("const t = `the form is dirty`;")).toBe(false);
    expect(hasDirtyState('const u = "http://x"; const dirty = true;')).toBe(true);
    expect(hasDirtyState("const t = `${isDirty ? 1 : 2}`;")).toBe(true);
    // either hook is a guard; one named only in a comment or a string is not
    expect(isGuarded("const l = useDraftEditLeaveGuard('product', d, e, r, '/p');")).toBe(true);
    expect(isGuarded("const l = useRecordLeaveGuard({ what: 'x' });")).toBe(true);
    expect(isGuarded('// useRecordLeaveGuard\nconst s = "useDraftEditLeaveGuard";')).toBe(false);
  });

  it("the two W-1502 PR1 screens are wired to the guard", () => {
    for (const rel of [
      "app/(dashboard)/sales-agents/[id]/page.tsx",
      "app/(dashboard)/settings/_components/SidebarEditor.tsx",
    ]) {
      const src = read(rel);
      expect(src).toMatch(/useRecordLeaveGuard\(\{/);
      expect(src).toMatch(/\{leave\.dialog\}/);
    }
  });

  it("the product Details form is guarded through useDraftEditLeaveGuard", () => {
    const src = read("app/(dashboard)/products/[id]/page.tsx");
    expect(isGuarded(src)).toBe(true);
    expect(src).toMatch(/\{leaveGuard\.dialog\}/);
  });
});
