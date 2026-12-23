import { emailIs, emailToStore } from "./any-case";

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

describe("emailToStore", () => {
  const heldBy = (stored: string[]) => async (email: string) =>
    stored.includes(email) ? { id: "u1" } : null;

  it("stores small letters without the spaces around", async () => {
    expect(await emailToStore(" Owner@Acme.example ", heldBy([]))).toBe("owner@acme.example");
  });

  it("asks nobody when the address was typed in small letters", async () => {
    const find = jest.fn();
    expect(await emailToStore("owner@acme.example", find)).toBe("owner@acme.example");
    expect(find).not.toHaveBeenCalled();
  });

  it("typed twice with the same capitals: the second is the stored spelling, so it is found in use", async () => {
    const held = heldBy(["owner@acme.example"]);
    expect(await emailToStore("Owner@Acme.example", held)).toBe("owner@acme.example");
  });

  it("an older account stored with these capitals is still found in use", async () => {
    const held = heldBy(["Owner@Acme.example"]);
    expect(await emailToStore("Owner@Acme.example", held)).toBe("Owner@Acme.example");
  });
});
