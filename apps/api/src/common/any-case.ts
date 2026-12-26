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
