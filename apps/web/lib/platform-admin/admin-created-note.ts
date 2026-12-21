/**
 * The line under a freshly created tenant admin's temporary password (row 551, B855). The email carries a link to choose
 * a password, never the password itself, and "emailed" is only said when the API reports a delivered send
 * (`emailSent`): the mail is best-effort, so a failed or missing send must never read as sent.
 */
export function adminCreatedNote(emailSent: boolean | null | undefined): string {
  return emailSent === true
    ? "We also emailed the admin a link to choose their own password. They must change this one the first time they sign in."
    : "The sign-in link could not be emailed, so pass this password to the admin yourself. They must change it the first time they sign in.";
}
