import type { CustomerLink, Prisma } from "@prisma/client";
import type { PrismaService } from "../prisma/prisma.service";

type LinkDb = Pick<PrismaService, "customerLink">;

/** The where of a status change: the row, and the status and marker the caller read. */
export const linkStateWhere = (link: CustomerLink): Prisma.CustomerLinkWhereInput => ({
  id: link.id,
  status: link.status,
  disconnectedBy: link.disconnectedBy,
});

/** Each status change is conditional on the state it read. True when the write counted. */
export async function changeLinkIf(
  db: LinkDb,
  link: CustomerLink,
  data: Prisma.CustomerLinkUncheckedUpdateManyInput,
): Promise<boolean> {
  const { count } = await db.customerLink.updateMany({ where: linkStateWhere(link), data });
  return count === 1;
}

/**
 * Read, decide, write conditionally; when the write did not count, read again and decide again.
 * `decide` returns null for "nothing to do". Resolves to the link as last read, and whether a write counted.
 */
export async function applyLinkChange(
  db: LinkDb,
  where: Prisma.CustomerLinkWhereInput,
  decide: (link: CustomerLink) => Prisma.CustomerLinkUncheckedUpdateManyInput | null,
  rounds = 3,
): Promise<{ applied: boolean; link: CustomerLink | null; exhausted: boolean }> {
  let link: CustomerLink | null = null;
  for (let i = 0; i < rounds; i++) {
    link = await db.customerLink.findFirst({ where });
    if (!link) return { applied: false, link, exhausted: false };
    const data = decide(link);
    if (!data) return { applied: false, link, exhausted: false };
    if (await changeLinkIf(db, link, data)) return { applied: true, link, exhausted: false };
  }
  return { applied: false, link, exhausted: true };
}
