import { SECTIONS, sectionSentence } from "./section-model";

describe("Setup sections (W-1954 A2a)", () => {
  it("there are exactly three, in the ruled order, each with one key", () => {
    expect(SECTIONS.map((s) => s.key)).toEqual(["plan", "features", "settings"]);
    expect(SECTIONS.map((s) => s.title)).toEqual(["Plan and price", "Features", "Settings"]);
    expect(new Set(SECTIONS.map((s) => s.key)).size).toBe(3);
  });

  it("each section has one plain sentence that names the business", () => {
    expect(sectionSentence("plan", "Acme Supply")).toBe(
      "What Acme Supply pays each month, and why.",
    );
    expect(sectionSentence("features", "Acme Supply")).toBe(
      "What Acme Supply can use. A switch changes it for this business only, and nothing changes until you save.",
    );
    expect(sectionSentence("settings", "Acme Supply")).toBe("How Acme Supply works day to day.");
  });
});
