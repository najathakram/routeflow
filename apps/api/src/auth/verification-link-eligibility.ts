/**
 * Who may use an emailed verification link to be activated and signed in.
 *
 * Only a signup admin that has never signed in AND still holds a live sign-up link. Every other account (already
 * active, any other role, signed in before, holding a session row, created before the sign-in timestamp was
 * recorded, or whose links were all burned) is refused and must sign in the normal way.
 *
 * B448: status alone cannot tell "never verified" from "deactivated by another admin" (both are INACTIVE). The live
 * link row is the discriminator: registration writes one (`issueSignupLink`), a resend adds one, opening one ends them all,
 * and every deactivation, email change or role change burns it in the same transaction (`revokeUserLinkTokens`,
 * SA-1096). So a deactivated admin has no live row and can neither use an old link nor get a new one.
 */
import * as crypto from "crypto";
import type { Prisma } from "@prisma/client";
import type { PrismaService } from "../prisma/prisma.service";
import { emailIs } from "../common/any-case";
import { revokeUserLinkTokens } from "./link-token-revocation";

/** Earliest creation date for which the sign-in timestamp (`User.lastLoginAt`) is reliable. */
export const SIGN_IN_TIMESTAMP_RELIABLE_FROM = new Date("2026-09-29T00:00:00.000Z");

/**
 * B448 legacy window: an account created before this instant may have registered before sign-up links were written
 * to `UserEmailVerificationToken`. Such an account, with no link row ever written, is treated as pending only while it
 * is the sole account of its business (nobody else exists who could have deactivated it). Accounts created from this
 * instant on are judged by their link rows alone. STOP RULE: must sit after the deploy that ships `issueSignupLink`;
 * if that deploy is not live a week before this date, move the date in the same window (a sign-up registered after the
 * date but before the deploy has no row and would be refused).
 * remove the legacy branch once a census reads zero row-less pending sign-ups, added 2026-11-09
 */
export const SIGNUP_LINK_ROWS_FROM = new Date("2027-01-15T00:00:00.000Z");

/** How long a sign-up link lives; the JWT and its row carry the same life. */
export const SIGNUP_LINK_TTL_MS = 24 * 60 * 60 * 1000;

/** Coded 400 payload for a refused link. Same copy for every refused class. */
export const VERIFICATION_REFUSED = {
  statusCode: 400,
  code: "ALREADY_VERIFIED",
  message: "Already verified — please sign in",
  error: "Bad Request",
} as const;

export interface VerificationCandidate {
  id: string;
  role: string;
  status: string;
  lastLoginAt: Date | null;
  createdAt: Date;
  tenantId: string | null;
}

export interface VerificationDb {
  refreshToken: { count(args: { where: { userId: string } }): Promise<number> };
  userEmailVerificationToken: {
    count(args: { where: { userId: string; usedAt?: null } }): Promise<number>;
  };
  user: { count(args: { where: { tenantId: string; deletedAt: null } }): Promise<number> };
}

/** `live`: holds an unused link row. `legacy`: pre-row sign-up, sole account of its business. `none`: refused. */
export type SignupLinkState = "live" | "legacy" | "none";

export function hashSignupLinkId(jti: string): string {
  return crypto.createHash("sha256").update(jti).digest("hex");
}

export async function signupLinkState(
  db: VerificationDb,
  user: VerificationCandidate,
): Promise<SignupLinkState> {
  const live = await db.userEmailVerificationToken.count({
    where: { userId: user.id, usedAt: null },
  });
  if (live > 0) return "live";
  // A row that exists but is used means a link was opened, or burned by a deactivation.
  const ever = await db.userEmailVerificationToken.count({ where: { userId: user.id } });
  if (ever > 0) return "none";
  if (!user.tenantId || !(user.createdAt instanceof Date)) return "none";
  if (user.createdAt >= SIGNUP_LINK_ROWS_FROM) return "none";
  const accounts = await db.user.count({ where: { tenantId: user.tenantId, deletedAt: null } });
  return accounts === 1 ? "legacy" : "none";
}

/**
 * The ONE rule for "this account has never signed in", shared by the sign-up link (B448) and the email-change hold
 * (B461). `lastLoginAt` alone is not proof: `refresh()` never stamps it, the stamp is best effort, and it is
 * unreliable before `SIGN_IN_TIMESTAMP_RELIABLE_FROM`. So true only when ALL hold: `lastLoginAt` is null, the account
 * was created on or after that date, and it owns no refresh-token row. An unknown `lastLoginAt` or `createdAt` is
 * "may have signed in" (false).
 */
export async function hasNeverSignedIn(
  db: Pick<VerificationDb, "refreshToken">,
  user: { id: string; lastLoginAt?: Date | null; createdAt?: Date | null },
): Promise<boolean> {
  if (user.lastLoginAt !== null) return false;
  if (!(user.createdAt instanceof Date) || user.createdAt < SIGN_IN_TIMESTAMP_RELIABLE_FROM) {
    return false;
  }
  return (await db.refreshToken.count({ where: { userId: user.id } })) === 0;
}

/** The account-class test plus the link state; `none` for every refused case. */
export async function verificationLinkState(
  db: VerificationDb,
  user: VerificationCandidate,
): Promise<SignupLinkState> {
  if (user.status !== "INACTIVE") return "none";
  if (user.role !== "TENANT_ADMIN") return "none";
  if (!(await hasNeverSignedIn(db, user))) return "none";
  return signupLinkState(db, user);
}

export async function mayUseVerificationLink(
  db: VerificationDb,
  user: VerificationCandidate,
): Promise<boolean> {
  return (await verificationLinkState(db, user)) !== "none";
}

/** Nobody has this many businesses waiting on one address; it only bounds the read. */
const WAITING_READ_MAX = 50;

/**
 * The sign-ups still waiting on this address, newest first, at most `max`: for "Send it again" and "Forgot password".
 * Judged by `mayUseVerificationLink`, so an admin somebody turned off is not one. With `tenantId`, that business only.
 */
export async function waitingSignups(
  db: VerificationDb & Pick<PrismaService, "user">,
  email: string,
  max: number,
  tenantId?: string,
) {
  const candidates = await db.user.findMany({
    where: {
      email: emailIs(email),
      status: "INACTIVE",
      role: "TENANT_ADMIN",
      lastLoginAt: null,
      deletedAt: null,
      ...(tenantId ? { tenantId } : {}),
      tenant: { deletedAt: null, status: { notIn: ["SUSPENDED", "CANCELLED"] } },
    },
    include: { tenant: { select: { id: true, name: true, slug: true } } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: WAITING_READ_MAX,
  });
  const waiting: typeof candidates = [];
  for (const user of candidates) {
    if (waiting.length >= max) break;
    if (await mayUseVerificationLink(db, user)) waiting.push(user);
  }
  return waiting;
}

/**
 * SQL, not the typed client, for the same reason as `link-token-revocation.ts`: the tenant transaction proxy adds
 * `tenantId` to typed writes and the token table has no such column. The raw tag runs on whatever client the caller
 * holds (a tenant transaction, a plain one, or the service).
 */
type RawDb = Pick<Prisma.TransactionClient, "$executeRaw"> | Pick<PrismaService, "$executeRaw">;

/** The audit reason of a let-in; opening the link writes `email_verify` in the same row. */
const LET_IN = "let_in";

/**
 * W-2918: the back office lets a waiting sign-up in without its link. The caller holds the User row lock and passes the
 * row read under it. True: the account is ACTIVE and its links are burned. False: it is not waiting, nothing written.
 * The rule is `mayUseVerificationLink`, never the status alone, so an admin somebody turned off stays off (B448).
 * `emailVerifiedAt` is left alone: nobody proved the mailbox. The audit row says so (`hasProvenAddress` reads it); it
 * has the shape of the one opening the link writes, and commits or rolls back with the let-in.
 */
export async function admitWaitingSignup(
  tx: VerificationDb & Pick<Prisma.TransactionClient, "$executeRaw" | "user" | "auditLog">,
  user: VerificationCandidate,
): Promise<boolean> {
  const state = await verificationLinkState(tx, user);
  if (state === "none") return false;
  if (state === "legacy") await issueSignupLink(tx, user.id); // so it has a row too, burned with the rest just below
  await tx.user.update({ where: { id: user.id }, data: { status: "ACTIVE" } });
  await revokeUserLinkTokens(tx, user.id);
  await tx.auditLog.create({
    data: {
      tenantId: user.tenantId,
      action: "user.activate",
      entityType: "User",
      entityId: user.id,
      meta: { reason: LET_IN },
    },
  });
  return true;
}

/**
 * Is this staff address safe to mail private details to? ACTIVE, no sign-up link still waiting, and not let in by the
 * back office, unless a confirmed address change has proven one since. "ACTIVE with no unused link" alone is not
 * enough: a let-in burns the links of an address nobody has proven.
 */
export async function hasProvenAddress(
  db:
    | Pick<Prisma.TransactionClient, "userEmailVerificationToken" | "auditLog">
    | Pick<PrismaService, "userEmailVerificationToken" | "auditLog">,
  user: { id: string; status: string; emailVerifiedAt: Date | null },
): Promise<boolean> {
  if (user.status !== "ACTIVE") return false;
  if (user.emailVerifiedAt) return true;
  if (await db.userEmailVerificationToken.count({ where: { userId: user.id, usedAt: null } })) {
    return false;
  }
  return !(await wasLetInUnconfirmed(db, user));
}

/** Let in by the back office, and no address confirmed since. */
export async function wasLetInUnconfirmed(
  db: Pick<Prisma.TransactionClient, "auditLog"> | Pick<PrismaService, "auditLog">,
  user: { id: string; emailVerifiedAt: Date | null },
): Promise<boolean> {
  if (user.emailVerifiedAt) return false;
  const letIns = await db.auditLog.count({
    where: {
      entityType: "User",
      entityId: user.id,
      action: "user.activate",
      meta: { path: ["reason"], equals: LET_IN },
    },
  });
  return letIns > 0;
}

/**
 * Write a fresh sign-up link row for the user. Earlier links keep working until one is opened (`claimSignupLink`).
 * Returns the link id (`jti`) the JWT must carry; only its hash is stored.
 */
export async function issueSignupLink(
  tx: RawDb,
  userId: string,
  now: Date = new Date(),
): Promise<string> {
  const jti = crypto.randomBytes(32).toString("hex");
  const expiresAt = new Date(now.getTime() + SIGNUP_LINK_TTL_MS);
  await tx.$executeRaw`INSERT INTO "UserEmailVerificationToken" ("id", "userId", "tokenHash", "expiresAt", "createdAt") VALUES (${crypto.randomUUID()}, ${userId}, ${hashSignupLinkId(jti)}, ${expiresAt}, ${now})`;
  return jti;
}

/** A sign-up that got a link this recently gets no second mail from a public request. */
const SIGNUP_LINK_PAUSE_MS = 2 * 60 * 1000;

/** Did a link go out to this account in the last two minutes? The caller holds the User row lock. */
export async function hasRecentSignupLink(
  tx: Pick<Prisma.TransactionClient, "userEmailVerificationToken">,
  userId: string,
): Promise<boolean> {
  const since = new Date(Date.now() - SIGNUP_LINK_PAUSE_MS);
  const recent = await tx.userEmailVerificationToken.count({
    where: { userId, usedAt: null, createdAt: { gt: since } },
  });
  return recent > 0;
}

/**
 * The mail with this link did not go out, so it must not hold the next request back. Only its age changes: a used or
 * deleted row would end the account's sign-up (`signupLinkState`).
 */
export async function forgetSignupLinkSend(db: RawDb, jti: string): Promise<void> {
  const createdAt = new Date(Date.now() - SIGNUP_LINK_PAUSE_MS);
  await db.$executeRaw`UPDATE "UserEmailVerificationToken" SET "createdAt" = ${createdAt} WHERE "tokenHash" = ${hashSignupLinkId(jti)}`;
}

/**
 * Consume the live, unexpired row the link names, and end the account's other links with it. True only for the one
 * caller that wins it.
 */
export async function claimSignupLink(
  tx: RawDb,
  userId: string,
  jti: string,
  now: Date = new Date(),
): Promise<boolean> {
  const count =
    await tx.$executeRaw`UPDATE "UserEmailVerificationToken" SET "usedAt" = ${now} WHERE "userId" = ${userId} AND "tokenHash" = ${hashSignupLinkId(jti)} AND "usedAt" IS NULL AND "expiresAt" > ${now}`;
  if (count !== 1) return false;
  await tx.$executeRaw`UPDATE "UserEmailVerificationToken" SET "usedAt" = ${now} WHERE "userId" = ${userId} AND "usedAt" IS NULL`;
  return true;
}
