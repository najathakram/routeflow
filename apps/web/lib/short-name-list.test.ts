import { shortNameList } from "./short-name-list";

/** W-2984: a message names at most three people, then the count, so 50 names never fill a phone screen. */
describe("shortNameList", () => {
  const fifty = ["Ann", "Ben", "Cy", ...Array.from({ length: 47 }, (_, i) => `Shop ${i + 4}`)];

  it.each([
    [[], ""],
    [["Ann"], "Ann"],
    [["Ann", "Ben"], "Ann and Ben"],
    [["Ann", "Ben", "Cy"], "Ann, Ben and Cy"],
    [["Ann", "Ben", "Cy", "Dee"], "Ann, Ben, Cy and Dee"], // "Dee" is no longer than "1 more"
    [["Ann", "Ben", "Cy", "Acme Corner Market"], "Ann, Ben, Cy and 1 more"],
    [["Ann", "Ben", "Cy", "Dee", "Eve"], "Ann, Ben, Cy and 2 more"],
    [fifty, "Ann, Ben, Cy and 47 more"],
  ])("%j", (names, text) => {
    expect(shortNameList(names)).toBe(text);
  });

  it.each([
    [["Ann"], 1, "Ann and 1 more"],
    [["Ann", "Ben", "Cy", "Dee"], 2, "Ann, Ben, Cy and 3 more"],
  ])("%j with %i unnamed", (names, unnamed, text) => {
    expect(shortNameList(names, unnamed)).toBe(text);
  });
});
