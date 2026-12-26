import { emailIs } from "./any-case";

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
