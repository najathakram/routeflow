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
});
