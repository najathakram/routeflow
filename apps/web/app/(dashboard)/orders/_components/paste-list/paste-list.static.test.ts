import * as fs from "fs";
import * as path from "path";

/**
 * W-2475 (attack 1): a pasted row never starts a default-unit (pending) line. `startOnDefaultUnit` on a settled
 * line lands in the classic `qty + 1` merge, so every paste row goes through the `ordered` seam instead.
 */
const DIR = __dirname;
const files = fs.readdirSync(DIR).filter((f) => /\.(ts|tsx)$/.test(f) && !/\.test\.tsx?$/.test(f));

describe("paste-list/ never starts a row on the default unit", () => {
  it("the folder has production files to check", () => {
    expect(files).toEqual(
      expect.arrayContaining(["resolve-row-unit.ts", "use-paste-list.ts", "PasteListDialog.tsx"]),
    );
  });

  it("no file under paste-list/ names startOnDefaultUnit", () => {
    for (const f of files) {
      const src = fs.readFileSync(path.join(DIR, f), "utf8");
      expect({ file: f, named: /startOnDefaultUnit/.test(src) }).toEqual({ file: f, named: false });
    }
  });
});
