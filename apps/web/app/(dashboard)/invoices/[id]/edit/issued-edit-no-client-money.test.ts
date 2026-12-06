import { readFileSync } from "fs";
import { join } from "path";

describe("IssuedEditReview does no money arithmetic (IF-2.13)", () => {
  const src = readFileSync(join(__dirname, "_components", "IssuedEditReview.tsx"), "utf8");
  it("never imports the pricing package", () => {
    expect(src).not.toMatch(/@routeflow\/pricing/);
  });
  it("applies no + - * to a preview field", () => {
    expect(src).not.toMatch(/preview\.\w+\s*[-+*]\s*[\w(]/);
    expect(src).not.toMatch(/[\w)]\s*[-+*]\s*preview\.\w+/);
  });
});
