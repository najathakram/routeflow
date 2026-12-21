import { adminCreatedNote } from "./admin-created-note";

describe("adminCreatedNote (row 551, B855)", () => {
  it("says a link was emailed only when the API reports a delivered send, and never says the password was", () => {
    const note = adminCreatedNote(true);
    expect(note).toMatch(/emailed the admin a link to choose their own password/);
    expect(note).not.toMatch(/password was (also )?emailed|emailed (it|the password)/i);
    expect(note).toMatch(/change this one the first time they sign in/);
  });

  it.each([false, undefined, null])(
    "%s: never claims an email; tells the super admin to pass it on",
    (v) => {
      const note = adminCreatedNote(v as never);
      expect(note).not.toMatch(/emailed the admin/);
      expect(note).toMatch(/could not be emailed/);
      expect(note).toMatch(/change it the first time they sign in/);
    },
  );
});
