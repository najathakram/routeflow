import {
  BadRequestException,
  ConflictException,
  GoneException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from "@nestjs/common";
import * as crypto from "crypto";
import { PrismaService } from "../prisma/prisma.service";
import { revokeBuyerLinkTokens } from "../auth/link-token-revocation";
import { EmailService } from "../email/email.service";
import { AppleOAuthService } from "../auth/apple-oauth.service";
import { BuyerMergeRequestStatus, MergeInitiator } from "@prisma/client";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { webBaseUrl } from "../config/web-base-url";

@Injectable()
export class BuyerMergeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
    private readonly appleOAuth: AppleOAuthService,
  ) {}

  // ─── Buyer: initiate merge ────────────────────────────────────────────────────

  async initiateMerge(primaryBuyerId: string, secondaryEmail: string, notes?: string) {
    const primary = await this.prisma.buyerAccount.findUnique({ where: { id: primaryBuyerId } });
    if (!primary || primary.status === "DELETED")
      throw new NotFoundException("Primary account not found");

    const secondary = await this.prisma.buyerAccount.findFirst({
      where: { email: secondaryEmail, status: { not: "DELETED" } },
    });
    if (!secondary) throw new NotFoundException("No active account found with that email address");
    if (secondary.id === primaryBuyerId)
      throw new BadRequestException("Cannot merge an account with itself");

    // Check for existing open merge request between these two accounts
    const existing = await this.prisma.buyerMergeRequest.findFirst({
      where: {
        primaryAccountId: primaryBuyerId,
        secondaryAccountId: secondary.id,
        status: {
          in: [
            BuyerMergeRequestStatus.PENDING_VERIFICATION,
            BuyerMergeRequestStatus.PENDING_REVIEW,
          ],
        },
      },
    });
    if (existing)
      throw new ConflictException("An open merge request between these accounts already exists");

    // Check secondary isn't already a target of another pending merge
    const secondaryAsTarget = await this.prisma.buyerMergeRequest.findFirst({
      where: {
        secondaryAccountId: secondary.id,
        status: {
          in: [
            BuyerMergeRequestStatus.PENDING_VERIFICATION,
            BuyerMergeRequestStatus.PENDING_REVIEW,
          ],
        },
      },
    });
    if (secondaryAsTarget)
      throw new ConflictException("This account is already pending another merge request");

    // Generate a one-time verification token
    const token = crypto.randomBytes(32).toString("hex");
    const expires = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24h

    const mergeRequest = await this.prisma.buyerMergeRequest.create({
      data: {
        primaryAccountId: primaryBuyerId,
        secondaryAccountId: secondary.id,
        status: BuyerMergeRequestStatus.PENDING_VERIFICATION,
        initiatedBy: MergeInitiator.BUYER,
        initiatorNotes: notes,
        verificationToken: token,
        verificationExpires: expires,
      },
    });

    const appUrl = webBaseUrl();
    const verifyUrl = `${appUrl}/buyer/verify-merge?token=${token}`;

    const sendResult = await this.emailService.sendMergeVerificationEmail({
      to: secondary.email,
      primaryEmail: primary.email,
      verifyUrl,
    });

    // R5: the whole flow hinges on the secondary account receiving the verify link. If
    // the email didn't actually go out, DON'T tell the buyer it "has been sent" — roll
    // back the (now unverifiable) pending request and surface an honest error.
    if (!sendResult.delivered) {
      await this.prisma.buyerMergeRequest
        .delete({ where: { id: mergeRequest.id } })
        .catch(() => {});
      throw new BadRequestException({
        code:
          sendResult.transport === "none"
            ? API_ERROR_CODES.EMAIL_NOT_CONFIGURED
            : API_ERROR_CODES.EMAIL_SEND_FAILED,
        message:
          sendResult.transport === "none"
            ? "Email isn't set up, so the verification email couldn't be sent. Ask the seller to configure email under Settings → Email, then try again."
            : "The verification email couldn't be sent right now. Please try again later.",
      });
    }

    return {
      id: mergeRequest.id,
      status: mergeRequest.status,
      message: `A verification email has been sent to ${secondaryEmail}. Once confirmed, a platform admin will review and complete the merge.`,
    };
  }

  // ─── Buyer: verify merge token ────────────────────────────────────────────────

  /**
   * The read-only validation in front of the consume: lookup by token, still pending
   * verification, not expired. Throws the same NotFound / BadRequest / Gone errors.
   */
  private async findPendingMergeByToken(token: string) {
    const mergeRequest = await this.prisma.buyerMergeRequest.findUnique({
      where: { verificationToken: token },
    });

    if (!mergeRequest) throw new NotFoundException("Invalid verification token");
    if (mergeRequest.status !== BuyerMergeRequestStatus.PENDING_VERIFICATION) {
      throw new BadRequestException("This merge request has already been processed");
    }
    if (mergeRequest.verificationExpires && mergeRequest.verificationExpires < new Date()) {
      throw new GoneException(
        "Verification token has expired. Please initiate a new merge request.",
      );
    }
    return mergeRequest;
  }

  /** The single-use consume, reached only by the explicit `POST verify-merge` confirm click. */
  async verifyMergeToken(token: string) {
    const mergeRequest = await this.findPendingMergeByToken(token);

    // Compare-and-set: the lookup above and this write are separate statements, so a concurrent
    // consume (token cleared) or an admin rejection (status REJECTED, token left in place) could
    // land in between. Only a row still holding THIS token and still PENDING_VERIFICATION is
    // consumed; losing the race is the same 404 a replay gets, never an overwrite of REJECTED.
    const consumed = await this.prisma.buyerMergeRequest.updateMany({
      where: {
        id: mergeRequest.id,
        verificationToken: token,
        status: BuyerMergeRequestStatus.PENDING_VERIFICATION,
        // a row that expired after the pre-check read cannot be consumed
        verificationExpires: { gt: new Date() },
      },
      data: {
        status: BuyerMergeRequestStatus.PENDING_REVIEW,
        verifiedAt: new Date(),
        verificationToken: null,
        verificationExpires: null,
      },
    });
    if (consumed.count === 0) throw new NotFoundException("Invalid verification token");

    return {
      success: true,
      message:
        "Your account ownership is confirmed. A platform admin will review and complete the merge shortly.",
    };
  }

  // ─── Tenant: suggest merge ────────────────────────────────────────────────────

  async suggestMerge(
    tenantId: string,
    primaryCustomerId: string,
    secondaryCustomerId: string,
    notes?: string,
  ) {
    if (primaryCustomerId === secondaryCustomerId)
      throw new BadRequestException("Cannot merge a customer with itself");

    // Resolve customer links to buyer accounts
    const [primaryLink, secondaryLink] = await Promise.all([
      this.prisma.customerLink.findFirst({
        where: { customerId: primaryCustomerId, tenantId },
        include: { customer: { select: { businessName: true } } },
      }),
      this.prisma.customerLink.findFirst({
        where: { customerId: secondaryCustomerId, tenantId },
        include: { customer: { select: { businessName: true } } },
      }),
    ]);

    if (!primaryLink?.buyerAccountId) {
      const c = primaryLink?.customer;
      throw new UnprocessableEntityException(
        `Customer "${c?.businessName ?? primaryCustomerId}" is not connected to a buyer portal account`,
      );
    }
    if (!secondaryLink?.buyerAccountId) {
      const c = secondaryLink?.customer;
      throw new UnprocessableEntityException(
        `Customer "${c?.businessName ?? secondaryCustomerId}" is not connected to a buyer portal account`,
      );
    }

    if (primaryLink.buyerAccountId === secondaryLink.buyerAccountId) {
      throw new ConflictException("Both customers are already linked to the same buyer account");
    }

    // Check for existing open merge request
    const existing = await this.prisma.buyerMergeRequest.findFirst({
      where: {
        primaryAccountId: primaryLink.buyerAccountId,
        secondaryAccountId: secondaryLink.buyerAccountId,
        status: {
          in: [
            BuyerMergeRequestStatus.PENDING_VERIFICATION,
            BuyerMergeRequestStatus.PENDING_REVIEW,
          ],
        },
      },
    });
    if (existing)
      throw new ConflictException("An open merge request between these accounts already exists");

    const mergeRequest = await this.prisma.buyerMergeRequest.create({
      data: {
        primaryAccountId: primaryLink.buyerAccountId,
        secondaryAccountId: secondaryLink.buyerAccountId,
        status: BuyerMergeRequestStatus.PENDING_REVIEW,
        initiatedBy: MergeInitiator.TENANT,
        initiatedByTenantId: tenantId,
        initiatorNotes: notes,
      },
    });

    return {
      id: mergeRequest.id,
      status: mergeRequest.status,
      message: "Merge suggestion submitted for admin review.",
    };
  }

  // ─── Admin: create merge request directly ─────────────────────────────────────

  async createAdminMergeRequest(primaryId: string, secondaryId: string, adminNotes?: string) {
    if (primaryId === secondaryId)
      throw new BadRequestException("Cannot merge an account with itself");

    const [primary, secondary] = await Promise.all([
      this.prisma.buyerAccount.findUnique({ where: { id: primaryId } }),
      this.prisma.buyerAccount.findUnique({ where: { id: secondaryId } }),
    ]);
    if (!primary || primary.status === "DELETED")
      throw new NotFoundException("Primary account not found");
    if (!secondary || secondary.status === "DELETED")
      throw new NotFoundException("Secondary account not found");

    const existing = await this.prisma.buyerMergeRequest.findFirst({
      where: {
        primaryAccountId: primaryId,
        secondaryAccountId: secondaryId,
        status: {
          in: [
            BuyerMergeRequestStatus.PENDING_VERIFICATION,
            BuyerMergeRequestStatus.PENDING_REVIEW,
          ],
        },
      },
    });
    if (existing)
      throw new ConflictException("An open merge request between these accounts already exists");

    const mergeRequest = await this.prisma.buyerMergeRequest.create({
      data: {
        primaryAccountId: primaryId,
        secondaryAccountId: secondaryId,
        status: BuyerMergeRequestStatus.PENDING_REVIEW,
        initiatedBy: MergeInitiator.SUPER_ADMIN,
        adminNotes,
      },
    });

    return mergeRequest;
  }

  // ─── Admin: list merge requests ───────────────────────────────────────────────

  async listMergeRequests(query: { page?: number; limit?: number; status?: string }) {
    const page = Number(query.page ?? 1);
    const limit = Math.min(Number(query.limit ?? 20), 100);
    const skip = (page - 1) * limit;

    const where: any = {};
    if (query.status) where.status = query.status;

    const [data, total] = await Promise.all([
      this.prisma.buyerMergeRequest.findMany({
        where,
        skip,
        take: limit,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        include: {
          primaryAccount: { select: { id: true, email: true, name: true } },
          secondaryAccount: { select: { id: true, email: true, name: true } },
          initiatingTenant: { select: { id: true, name: true, slug: true } },
        },
      }),
      this.prisma.buyerMergeRequest.count({ where }),
    ]);

    return { data, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  }

  // ─── Admin: get merge request preview ────────────────────────────────────────

  async getMergeRequestPreview(mergeRequestId: string) {
    const req = await this.prisma.buyerMergeRequest.findUnique({
      where: { id: mergeRequestId },
      include: {
        primaryAccount: {
          include: {
            customerLinks: {
              include: {
                tenant: { select: { id: true, name: true, slug: true } },
                customer: { select: { id: true, businessName: true } },
              },
            },
          },
        },
        secondaryAccount: {
          include: {
            customerLinks: {
              include: {
                tenant: { select: { id: true, name: true, slug: true } },
                customer: { select: { id: true, businessName: true } },
              },
            },
          },
        },
        initiatingTenant: { select: { id: true, name: true, slug: true } },
      },
    });

    if (!req) throw new NotFoundException("Merge request not found");

    const primaryTenantIds = new Set(req.primaryAccount.customerLinks.map((l) => l.tenantId));

    const linksToTransfer = req.secondaryAccount.customerLinks.filter(
      (l) => !primaryTenantIds.has(l.tenantId),
    );
    const conflictingLinks = req.secondaryAccount.customerLinks.filter((l) =>
      primaryTenantIds.has(l.tenantId),
    );

    const googleIdTransfer = !req.primaryAccount.googleId && !!req.secondaryAccount.googleId;
    const googleIdConflict = !!req.primaryAccount.googleId && !!req.secondaryAccount.googleId;

    return {
      ...req,
      preview: {
        linksToTransfer,
        conflictingLinks,
        googleIdTransfer,
        googleIdConflict,
      },
    };
  }

  // ─── Admin: execute merge ─────────────────────────────────────────────────────

  async executeMerge(mergeRequestId: string) {
    const req = await this.prisma.buyerMergeRequest.findUnique({
      where: { id: mergeRequestId },
      include: {
        primaryAccount: true,
        secondaryAccount: true,
      },
    });

    if (!req) throw new NotFoundException("Merge request not found");
    if (req.status !== BuyerMergeRequestStatus.PENDING_REVIEW) {
      throw new BadRequestException("Only PENDING_REVIEW merge requests can be executed");
    }

    const { primaryAccount, secondaryAccount } = req;

    if (primaryAccount.status === "DELETED")
      throw new BadRequestException("Primary account is deleted");
    if (secondaryAccount.status === "DELETED")
      throw new BadRequestException("Secondary account is already deleted/merged");

    const { linksToTransfer, conflictingLinks } = await this.prisma.$transaction(async (tx) => {
      // Row 424: DECIDE first, as a compare-and-set on the status. Only one admin action can move a request out of
      // PENDING_REVIEW; a concurrent execute or reject finds count 0 and refuses with nothing applied. The claim also
      // row-locks the request, so the reads below see the state this decision applies to.
      const claimed = await tx.buyerMergeRequest.updateMany({
        where: { id: mergeRequestId, status: BuyerMergeRequestStatus.PENDING_REVIEW },
        data: { status: BuyerMergeRequestStatus.COMPLETED, completedAt: new Date() },
      });
      if (claimed.count === 0) throw mergeAlreadyDecided();

      // Get secondary's customer links (read AFTER the claim, inside the tx)
      const secondaryLinks = await tx.customerLink.findMany({
        where: { buyerAccountId: secondaryAccount.id },
      });

      // Determine which secondary links conflict (primary already has a link for same tenantId)
      const primaryLinks = await tx.customerLink.findMany({
        where: { buyerAccountId: primaryAccount.id },
      });
      const primaryTenantIds = new Set(primaryLinks.map((l) => l.tenantId));

      const linksToTransfer = secondaryLinks.filter((l) => !primaryTenantIds.has(l.tenantId));
      const conflictingLinks = secondaryLinks.filter((l) => primaryTenantIds.has(l.tenantId));

      // 1. Transfer non-conflicting CustomerLinks
      if (linksToTransfer.length > 0) {
        await tx.customerLink.updateMany({
          where: { id: { in: linksToTransfer.map((l) => l.id) } },
          data: { buyerAccountId: primaryAccount.id },
        });
      }

      // 2. Disconnect conflicting links
      if (conflictingLinks.length > 0) {
        await tx.customerLink.updateMany({
          where: { id: { in: conflictingLinks.map((l) => l.id) } },
          data: {
            status: "DISCONNECTED",
            disconnectedAt: new Date(),
            buyerAccountId: null,
          },
        });
      }

      // 3. Transfer googleId if primary has none and secondary has one
      if (!primaryAccount.googleId && secondaryAccount.googleId) {
        await tx.buyerAccount.update({
          where: { id: primaryAccount.id },
          data: { googleId: secondaryAccount.googleId },
        });
        await tx.buyerAccount.update({
          where: { id: secondaryAccount.id },
          data: { googleId: null },
        });
      }

      // 3b. Apple identity (BuyerAccount_appleId_key is UNIQUE): free the secondary's appleId FIRST
      // so the soft-deleted row can never shadow a later Apple sign-in, then let the primary inherit
      // it (and the encrypted refresh token used for /auth/revoke) only when it has none.
      if (secondaryAccount.appleId) {
        await tx.buyerAccount.update({
          where: { id: secondaryAccount.id },
          data: { appleId: null, appleRefreshTokenEnc: null },
        });
        if (!primaryAccount.appleId) {
          await tx.buyerAccount.update({
            where: { id: primaryAccount.id },
            data: {
              appleId: secondaryAccount.appleId,
              appleRefreshTokenEnc: secondaryAccount.appleRefreshTokenEnc,
            },
          });
        }
      }

      // 4. Invalidate all secondary's sessions
      await tx.buyerRefreshToken.deleteMany({
        where: { buyerAccountId: secondaryAccount.id },
      });

      // 5. Mark secondary as merged/deleted
      await tx.buyerAccount.update({
        where: { id: secondaryAccount.id },
        data: {
          status: "DELETED",
          deletedAt: new Date(),
          mergedIntoId: primaryAccount.id,
        },
      });
      // F03 slice 2 (SA-1096): the removed account's live links die with it.
      await revokeBuyerLinkTokens(tx, secondaryAccount.id);
      // 6. The merge request was completed by the claim above (row 424).
      return { linksToTransfer, conflictingLinks };
    });

    // B944: when the primary KEEPS its own Apple identity, the secondary's stored Apple refresh
    // token was just discarded by the transaction. Revoke it AT APPLE now, from the value loaded
    // BEFORE the merge, and only after the merge COMMITTED (a failed merge leaves the secondary's
    // grant alone). If the primary inherited the grant instead, nothing is revoked. Best-effort:
    // revokeRefreshToken logs and never throws; the .catch is belt and braces.
    if (secondaryAccount.appleId && primaryAccount.appleId) {
      await this.appleOAuth
        .revokeRefreshToken(secondaryAccount.appleRefreshTokenEnc, secondaryAccount.id)
        .catch(() => undefined);
    }

    // 7. Send notification emails (outside transaction)
    try {
      await this.emailService.sendMergeCompleteEmail({
        primaryEmail: primaryAccount.email,
        secondaryEmail: secondaryAccount.email,
        primaryName: primaryAccount.name ?? primaryAccount.email,
      });
    } catch (_) {
      // Email failure should not roll back the merge
    }

    return {
      success: true,
      message: "Merge completed successfully.",
      transferredLinks: linksToTransfer.length,
      disconnectedLinks: conflictingLinks.length,
    };
  }

  // ─── Admin: reject merge ──────────────────────────────────────────────────────

  async rejectMerge(mergeRequestId: string, adminNotes?: string) {
    const req = await this.prisma.buyerMergeRequest.findUnique({ where: { id: mergeRequestId } });
    if (!req) throw new NotFoundException("Merge request not found");
    if (req.status === BuyerMergeRequestStatus.COMPLETED) {
      throw new BadRequestException("Cannot reject a completed merge request");
    }
    if (req.status === BuyerMergeRequestStatus.REJECTED) {
      throw new BadRequestException("Merge request is already rejected");
    }

    // Row 424: compare-and-set — only a still-pending request is rejected; a concurrent execute or reject that got
    // there first leaves count 0, refused with nothing written (never a completed-and-rejected request).
    const { count } = await this.prisma.buyerMergeRequest.updateMany({
      where: {
        id: mergeRequestId,
        status: {
          in: [
            BuyerMergeRequestStatus.PENDING_VERIFICATION,
            BuyerMergeRequestStatus.PENDING_REVIEW,
          ],
        },
      },
      data: {
        status: BuyerMergeRequestStatus.REJECTED,
        rejectedAt: new Date(),
        adminNotes: adminNotes ?? req.adminNotes,
      },
    });
    if (count === 0) throw mergeAlreadyDecided();
    return this.prisma.buyerMergeRequest.findUniqueOrThrow({ where: { id: mergeRequestId } });
  }
}

/** Row 424: the loser of a concurrent execute / reject of one merge request. */
function mergeAlreadyDecided(): ConflictException {
  return new ConflictException({
    code: API_ERROR_CODES.MERGE_ALREADY_DECIDED,
    message: "This merge request was already decided.",
  });
}
