import { emailIs, hasAnyCase, sameAnyCase } from "./any-case";

describe("emailIs", () => {
  it.each([
    [" Owner@Acme.example ", "Owner@Acme.example"],
    ["jo_n@acme.example", "jo\\_n@acme.example"],
    ["j%@acme.example", "j\\%@acme.example"],
    ["j\\n@acme.example", "j\\\\n@acme.example"],
  ])("%s is compared as one literal value, in any capitals", (typed, equals) => {
    expect(emailIs(typed)).toEqual({ equals, mode: "insensitive" });
  });
});

it("hasAnyCase: the same escapes, for text inside other text", () => {
  expect(hasAnyCase("2% _a\\")).toEqual({ contains: "2\\% \\_a\\\\", mode: "insensitive" });
});

describe("sameAnyCase", () => {
  it("keeps the spaces around stored text and escapes only the three wildcard signs", () => {
    expect(sameAnyCase(" Acme 2% ")).toEqual({ equals: " Acme 2\\% ", mode: "insensitive" });
    expect(sameAnyCase("Acme (5ct).*")).toEqual({ equals: "Acme (5ct).*", mode: "insensitive" });
  });
});
