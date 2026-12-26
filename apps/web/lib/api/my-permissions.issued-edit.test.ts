import { deniedGroupsOf } from "./my-permissions";

describe("W-2915: Change sent invoices is off only when the server says so", () => {
  it("an answer without the group (an API not yet deployed) leaves it allowed", () => {
    expect(deniedGroupsOf({ groups: [] })).not.toContain("ISSUED_EDIT");
  });
  it("switched off is said outright", () => {
    expect(deniedGroupsOf({ groups: [], issuedEditOff: true })).toContain("ISSUED_EDIT");
  });
});
