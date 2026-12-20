import * as crypto from "crypto";
import type { PrismaService } from "../prisma/prisma.service";
import type { EmailService } from "../email/email.service";
import { MAIL_WALL_HOLD_CODE } from "../email/recipient-wall";
import { isInternalEmail } from "../common/internal-email";

/** How long a staff invite / admin-reset / welcome set-password link stays valid (NOTIFY-SPEC N2). */
export const SET_PASSWORD_TOKEN_TTL_MS = 72 * 60 * 60 * 1000;

/**
 * Issues a single-use, 72h set-password link for `userId` — the same PasswordResetToken model
 * and consuming endpoint (POST /auth/reset-password) as self-service reset. Any still-live
 * unused token for the user is deleted first, so only the newest link works. Only the SHA-256
 * of the token is stored.
 *
 * Shared by UsersService (staff invite / admin reset) and PlatformAdminService.createTenant
 * (#2439: the welcome email carries this link instead of a password).
 */
export async function issueSetPasswordLink(
  prisma: Pick<PrismaService, "passwordResetToken">,
  userId: string,
  webBaseUrl: string,
): Promise<{ url: string; expiresAt: Date; expiryHours: number }> {
  const rawToken = crypto.randomBytes(32).toString("hex");
  const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");
  const expiresAt = new Date(Date.now() + SET_PASSWORD_TOKEN_TTL_MS);
  await prisma.passwordResetToken.deleteMany({
    where: { userId, usedAt: null, expiresAt: { gt: new Date() } },
  });
  await prisma.passwordResetToken.create({ data: { userId, tokenHash, expiresAt } });
  return {
    url: `${webBaseUrl.replace(/\/+$/, "")}/reset-password?token=${rawToken}`,
    expiresAt,
    expiryHours: SET_PASSWORD_TOKEN_TTL_MS / (60 * 60 * 1000),
  };
}

/**
 * SA-1096: the ONE rule for issuing a set-password link to an account: it has an address, is ACTIVE and is not
 * deleted. A link minted while the account is off survives to its reactivation, which hands a locked-out person
 * a way back in (the admin reset's N2 rule). Every issuer asks here.
 */
export function mayMintInvite(account: {
  email: string | null;
  status: string;
  deletedAt?: Date | null;
}): boolean {
  return !!account.email && account.status === "ACTIVE" && !account.deletedAt;
}

/** Why a set-password email did not go out; null on `SetPasswordSendResult` when it did. */
export type SetPasswordSkipReason = "no-email" | "not-active" | "held" | "not-delivered" | "error";

export interface SetPasswordSendResult {
  emailSent: boolean;
  skippedReason: SetPasswordSkipReason | null;
}

export interface SetPasswordSendDeps {
  prisma: Pick<PrismaService, "passwordResetToken">;
  email: Pick<EmailService, "sendSetPasswordEmail">;
  /** `urls.web`: the base of the link the email carries. */
  webUrl: string;
  logger: { error(message: string): void };
}

/**
 * Emails a set-password link from the platform sender, to the account's own business. Takes a link that was already
 * minted (the platform reset mints inside its transaction) or mints one. A placeholder or empty address mints no
 * token. Never throws: the caller's own action succeeds whatever the delivery does, and the answer says which.
 * Logs name the user id only, never the address.
 */
export async function sendSetPasswordLink(
  deps: SetPasswordSendDeps,
  account: {
    id: string;
    email: string | null;
    username: string;
    /** The account's own business, read off its row (null for a platform account). */
    tenantId: string | null;
    status: string;
    deletedAt?: Date | null;
  },
  opts: {
    kind?: "invite" | "reset" | "team-reset";
    businessName?: string;
    link?: { url: string; expiryHours: number };
  },
): Promise<SetPasswordSendResult> {
  const skipped = (skippedReason: SetPasswordSkipReason): SetPasswordSendResult => ({
    emailSent: false,
    skippedReason,
  });
  if (!account.email || isInternalEmail(account.email)) return skipped("no-email");
  if (!mayMintInvite(account)) return skipped("not-active");
  try {
    const link = opts.link ?? (await issueSetPasswordLink(deps.prisma, account.id, deps.webUrl));
    const result = await deps.email.sendSetPasswordEmail({
      tenantId: account.tenantId,
      to: account.email,
      username: account.username,
      setPasswordUrl: link.url,
      expiryHours: link.expiryHours,
      ...(opts.kind ? { kind: opts.kind } : {}),
      ...(opts.businessName ? { businessName: opts.businessName } : {}),
    });
    if (result.delivered === true) return { emailSent: true, skippedReason: null };
    deps.logger.error(
      `Set-password email NOT delivered for user ${account.id}: transport=${result.transport} error=${result.error ?? "unknown"}.`,
    );
    return skipped(result.holdCode === MAIL_WALL_HOLD_CODE ? "held" : "not-delivered");
  } catch (err) {
    deps.logger.error(
      `Failed to send set-password email for user ${account.id}: ${(err as Error).name}.`,
    );
    return skipped("error");
  }
}
