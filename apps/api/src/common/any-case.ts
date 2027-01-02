/**
 * "Is it this text, whatever the capitals": a Prisma filter for one literal value. Prisma runs an insensitive `equals`
 * as ILIKE, where `_`, `%` and `\` are wildcards, so they are escaped here and stand for themselves. Never hand-write
 * `{ equals, mode: "insensitive" }` or an insensitive `not` (any-case-pin.spec.ts). An insensitive `in` is literal already.
 */
export const sameAnyCase = (value: string) => ({
  equals: value.replace(/[\\%_]/g, "\\$&"),
  mode: "insensitive" as const,
});

/** The same, for something a person typed: the spaces around it don't count. */
export const equalsAnyCase = (typed: string) => sameAnyCase(typed.trim());

/** The one way to look up a staff account by a typed address. */
export const emailIs = equalsAnyCase;
