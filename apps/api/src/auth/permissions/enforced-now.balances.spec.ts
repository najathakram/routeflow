import { STATEMENT_READ_GROUPS } from "../../customers/balance-access";
import { ENFORCED_NOW } from "./enforced-now";

/** Balances stay visible while ANY statement group is on, so a phrase about them must name the other groups. */
describe("ENFORCED_NOW balance phrases (W-2228)", () => {
  const phrases = ENFORCED_NOW.flatMap((e) =>
    e.actions.filter((a) => /balances/i.test(a)).map((a) => ({ group: e.group as string, a })),
  );

  it("there is at least one balance phrase", () => {
    expect(phrases.length).toBeGreaterThan(0);
  });

  it("each names every other statement group, so it does not over-claim", () => {
    for (const { group, a } of phrases) {
      for (const other of STATEMENT_READ_GROUPS.filter((g) => g !== group)) {
        expect(a.toLowerCase()).toContain(other.toLowerCase());
      }
    }
  });
});
