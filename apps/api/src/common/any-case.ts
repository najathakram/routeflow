/**
 * "Is it this text, whatever the capitals": a Prisma filter for one literal value. Prisma runs an insensitive `equals`
 * as ILIKE, where `_`, `%` and `\` are wildcards, so they are escaped here and stand for themselves. Never hand-write
 * `{ equals, mode: "insensitive" }` for something a person typed.
 */
export const equalsAnyCase = (typed: string) => ({
  equals: typed.trim().replace(/[\\%_]/g, "\\$&"),
  mode: "insensitive" as const,
});

/** The one way to look up a staff account by a typed address. */
export const emailIs = equalsAnyCase;

/**
 * The spelling a new account's address is stored in: small letters. "Already in use" compares this value. When the
 * business still holds the typed spelling itself (an account from before), that one stays, so it is still found in use.
 */
export async function emailToStore(
  typed: string,
  findHolder: (email: string) => Promise<unknown>,
): Promise<string> {
  const lower = typed.trim().toLowerCase();
  return lower === typed || !(await findHolder(typed)) ? lower : typed;
}
