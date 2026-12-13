import { ConflictException } from "@nestjs/common";
import type { CustomerLink, Prisma } from "@prisma/client";
import type { PrismaService } from "../prisma/prisma.service";

type LinkDb = Pick<PrismaService, "customerLink">;

/** The where of a status change: the row, and the status and marker the caller read. */
export const linkStateWhere = (link: CustomerLink): Prisma.CustomerLinkWhereInput => ({
  id: link.id,
  buyerAccountId: link.buyerAccountId,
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

/** The seller ends a link: any live row that is not already disconnected. */
export async function disconnectBySeller(
  db: LinkDb,
  where: Prisma.CustomerLinkWhereInput,
): Promise<"disconnected" | "not-connected"> {
  const { applied, exhausted } = await applyLinkChange(db, where, (l) =>
    l.status === "DISCONNECTED"
      ? null
      : {
          status: "DISCONNECTED",
          disconnectedBy: "SELLER",
          disconnectedAt: new Date(),
          // Revokes an outstanding invite with it, so it can never be redeemed or revived.
          inviteToken: null,
          inviteExpiresAt: null,
        },
  );
  if (exhausted) throw new ConflictException("This link just changed. Please try again.");
  return applied ? "disconnected" : "not-connected";
}

/** The seller approves a pending request: the slot is consumed and the marker is cleared. */
export const approvePending = (db: LinkDb, link: CustomerLink) =>
  changeLinkIf(db, link, {
    status: "ACTIVE",
    linkedAt: new Date(),
    inviteToken: null,
    inviteExpiresAt: null,
    disconnectedBy: null,
    disconnectedAt: null,
  });
