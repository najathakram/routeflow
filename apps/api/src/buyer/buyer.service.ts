import {
  ConflictException,
  GoneException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { EmailService } from "../email/email.service";
import { emailParagraph } from "../email/email-layout";
import { ConfigService } from "@nestjs/config";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import type { RequestSellerDto } from "./dto/request-seller.dto";
import type { Prisma } from "@prisma/client";
import { excludeWalkIn } from "../customers/walk-in-protected";
import { escapeHtml } from "../common/html-escape";
import { sellerAcceptsBuyerWrite, sellerUnavailableException } from "./seller-status-gate";
import { sellerDisplayName } from "../common/seller-display-name";
import { applyLinkChange, changeLinkIf } from "./link-state";

@Injectable()
export class BuyerService {
  private readonly logger = new Logger(BuyerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
    private readonly config: ConfigService,
    private readonly gateway: RouteFlowGateway,
  ) {}

  // ─── Seller listing ───────────────────────────────────────────────────────────

  async getSellers(buyerAccountId: string) {
    const links = await this.prisma.customerLink.findMany({
      // REG-B141: hide a seller that removed this buyer's customer record, so the switcher never offers a
      // seller whose routes the guard refuses. Stateless: restoring the customer lists it again.
      where: {
        buyerAccountId,
        status: { in: ["ACTIVE", "INVITED", "PENDING_SELLER_APPROVAL"] },
        customer: { deletedAt: null },
      },
      include: {
        tenant: {
          select: { id: true, name: true, slug: true },
        },
        customer: {
          select: { id: true, businessName: true, email: true },
        },
      },
      orderBy: { createdAt: "asc" },
    });

    // Also fetch tenant branding separately
    const result = await Promise.all(
      links.map(async (link) => {
        const config = await this.prisma.tenantConfig.findFirst({
          where: { tenantId: link.tenantId },
          select: { businessName: true, logoKey: true, primaryColor: true },
        });
        return {
          linkId: link.id,
          linkStatus: link.status,
          linkedAt: link.linkedAt,
          tenant: {
            id: link.tenant.id,
            slug: link.tenant.slug,
            name: sellerDisplayName(config, link.tenant),
            logoKey: config?.logoKey ?? null,
            primaryColor: config?.primaryColor ?? null,
          },
          // SECURITY (F4 roster oracle): a buyer's own un-approved request must not
          // confirm the seller's customer identity back to them. Reveal customer
          // identity only once the link is ACTIVE; pending/invited rows show the
          // seller branding + status badge only.
          customer: link.status === "ACTIVE" ? link.customer : null,
        };
      }),
    );
    return result;
  }

  // ─── Invite details (public, no auth needed) ──────────────────────────────────

  async getInviteDetails(token: string) {
    const link = await this.prisma.customerLink.findUnique({
      // REG-B141: an invite for a removed (soft-deleted) customer is not redeemable — it reads as
      // "not found", the same shape as a consumed token, so a removed customer can never be
      // reconnected into a portal the seller-context guard refuses. Stateless: restore re-enables it.
      where: { inviteToken: token, customer: { deletedAt: null } },
      include: {
        tenant: { select: { id: true, name: true, slug: true, status: true } },
      },
    });
    if (!link) throw new NotFoundException("Invite not found or already used");
    if (link.inviteExpiresAt && link.inviteExpiresAt < new Date()) {
      throw new GoneException("This invite link has expired");
    }
    // PENDING_SELLER_APPROVAL is also redeemable: a buyer-initiated request against an
    // INVITED row flips the status but PRESERVES inviteToken/inviteExpiresAt, and the
    // true invitee's emailed link must keep working (acceptInvite then flips the row to
    // ACTIVE under THEIR account). Any other status means the token was consumed.
    if (link.status !== "INVITED" && link.status !== "PENDING_SELLER_APPROVAL") {
      throw new ConflictException("This invite has already been used");
    }
    const tenantConfig = await this.prisma.tenantConfig.findFirst({
      where: { tenantId: link.tenantId },
      select: { businessName: true, logoKey: true, primaryColor: true },
    });
    // Row 397: the preview follows the seller's workspace status through the SAME rule the accept uses (SA-776 GAP-2,
    // seller-status-gate.ts), so a suspended / cancelled / read-only seller's invite is not shown as valid and then refused
    // on accept. The refusal carries the seller's display name (the very name a valid invite shows this token holder).
    const verdict = sellerAcceptsBuyerWrite({
      sellerStatus: link.tenant.status,
      sellerId: link.tenantId,
      logger: this.logger,
      context: "GET /api/v1/buyer/invites/:token/details",
    });
    if (!verdict.allowed) {
      throw sellerUnavailableException(sellerDisplayName(tenantConfig, link.tenant));
    }

    return {
      sellerName: sellerDisplayName(tenantConfig, link.tenant),
      sellerSlug: link.tenant.slug,
      logoKey: tenantConfig?.logoKey ?? null,
      primaryColor: tenantConfig?.primaryColor ?? null,
      inviteMethod: link.inviteMethod,
      expiresAt: link.inviteExpiresAt,
    };
  }

  // ─── Accept invite ────────────────────────────────────────────────────────────

  async acceptInvite(token: string, buyerAccountId: string) {
    return this.prisma.$transaction(async (tx) => {
      const link = await tx.customerLink.findUnique({
        // REG-B141: same gate as getInviteDetails — a removed customer's invite is not redeemable,
        // so acceptInvite can never flip its link back to ACTIVE (no write, no tenantSlug handed
        // back to the client) while the guard refuses every seller-scoped route.
        where: { inviteToken: token, customer: { deletedAt: null } },
        include: { tenant: { select: { name: true, slug: true, status: true } } },
      });

      if (!link) throw new NotFoundException("Invite not found or already used");
      if (link.inviteExpiresAt && link.inviteExpiresAt < new Date()) {
        throw new GoneException("This invite link has expired");
      }
      // Same gate as getInviteDetails: a row still carrying the token is still redeemable
      // even after a buyer-initiated request moved it to PENDING_SELLER_APPROVAL. The
      // update below overwrites buyerAccountId with the token holder and clears the token.
      if (link.status !== "INVITED" && link.status !== "PENDING_SELLER_APPROVAL") {
        throw new ConflictException("This invite has already been used");
      }

      // SA-776 GAP-2: the acceptance follows the seller's workspace status through the ONE buyer-write rule
      // (seller-status-gate.ts), before any write - a refusal leaves the invite token on the row.
      const verdict = sellerAcceptsBuyerWrite({
        sellerStatus: link.tenant.status,
        sellerId: link.tenantId,
        logger: this.logger,
        context: "POST /api/v1/buyer/invites/:token/accept",
      });
      if (!verdict.allowed) throw sellerUnavailableException();

      // Check if buyer already has a link to this tenant
      const existing = await tx.customerLink.findFirst({
        where: { buyerAccountId, tenantId: link.tenantId, id: { not: link.id } },
      });
      if (existing && existing.status === "ACTIVE") {
        throw new ConflictException("You are already connected to this seller");
      }

      // F03 slice 2 (SA-1096): the claim is one conditional write (the token and a redeemable status are in its
      // predicate), so two accepts of one invite cannot both win: the loser reads the spent invite's answer.
      const claim = await tx.customerLink.updateMany({
        where: {
          id: link.id,
          inviteToken: token,
          status: { in: ["INVITED", "PENDING_SELLER_APPROVAL"] },
        },
        data: {
          buyerAccountId,
          status: "ACTIVE",
          linkedAt: new Date(),
          inviteToken: null,
          inviteExpiresAt: null,
        },
      });
      if (claim.count !== 1) throw new ConflictException("This invite has already been used");

      this.logger.log(`BuyerAccount ${buyerAccountId} linked to tenant ${link.tenantId}`);

      return {
        message: `Successfully connected to ${link.tenant.name}`,
        tenantSlug: link.tenant.slug,
        linkId: link.id,
      };
    });
  }

  // ─── Customer requests seller (buyer-initiated flow) ──────────────────────────

  async requestSeller(
    buyerAccountId: string,
    dto: RequestSellerDto,
    retried = false,
  ): Promise<{
    message: string;
    linkId: string;
    pending?: boolean;
    needsEmailVerification?: boolean;
  }> {
    const account = await this.prisma.buyerAccount.findUnique({
      where: { id: buyerAccountId },
      select: { email: true, name: true, emailVerified: true, status: true },
    });
    if (!account || account.status === "DELETED") throw new UnauthorizedException();
    const signInEmail = account.email.toLowerCase();

    // Resolve tenant
    const tenant = await this.prisma.tenant.findUnique({ where: { slug: dto.sellerSlug } });
    if (!tenant) throw new NotFoundException("Seller not found");
    // SA-776 GAP-2: the ONE buyer-write rule (seller-status-gate.ts). A suspended / cancelled seller keeps answering
    // exactly as before (a seller that does not exist); a READ_ONLY seller follows SELLER_READ_ONLY_BUYER_GATE.
    const verdict = sellerAcceptsBuyerWrite({
      sellerStatus: tenant.status,
      sellerId: tenant.id,
      logger: this.logger,
      context: "POST /api/v1/buyer/sellers/request",
    });
    if (!verdict.allowed) {
      if (verdict.reason === "SELLER_BLOCKED") throw new NotFoundException("Seller not found");
      throw sellerUnavailableException();
    }

    // Find customer at that tenant matching the email the buyer TYPED (a claim, not proof).
    // Check both the customer's own email field AND their linked User's login email.
    const claimedEmail = dto.emailAtSeller.toLowerCase();
    // REG-B141: a removed (soft-deleted) customer is not connectable. Filtering here — before any
    // link read, upsert, seller email or socket emit — is what keeps the answer consistent with
    // getSellers (hides it) and the seller-context guard (403s it): no "already connected" 409 and
    // no "Connected!" for a portal that is refused. Stateless, so restore re-enables it.
    // The tenant's walk-in customer is a system row: never matched, linked or auto-approved here.
    const customer = await this.prisma.customer.findFirst({
      where: excludeWalkIn<Prisma.CustomerWhereInput>({
        tenantId: tenant.id,
        deletedAt: null,
        OR: [{ email: claimedEmail }, { user: { email: claimedEmail } }],
      }),
      include: { user: { select: { email: true } } },
    });
    if (!customer) {
      throw new NotFoundException(
        "No customer account found with that email at this seller. Contact the seller to send you an invite.",
      );
    }

    // Ownership is proven ONLY by the email the buyer AUTHENTICATED with.
    // `emailAtSeller` is a claim; auto-approving on it let any buyer type any
    // customer's email and instantly read their invoices and pricing.
    //
    // AND that sign-in email must be VERIFIED (mailbox proven). Registration alone
    // issues tokens without any mailbox check, so before this gate an attacker could
    // simply REGISTER under a victim customer's address and auto-connect. Now
    // `emailVerified` is set only by clicking the emailed link
    // (BuyerAuthService.verifyEmail), by Google sign-in (Google attests the mailbox),
    // or by the one-time migration that grandfathered accounts predating this gate
    // (20260823_add_buyer_email_verification — without it every existing password
    // buyer would have dropped into seller-review, since the flag was write-only).
    // An unverified match falls through to PENDING_SELLER_APPROVAL, never ACTIVE.
    const customerEmails = [customer.email, customer.user?.email]
      .filter(Boolean)
      .map((e) => String(e).toLowerCase());
    const signInEmailMatches = customerEmails.includes(signInEmail);
    // Check for existing link
    const existing = await this.prisma.customerLink.findFirst({
      where: { customerId: customer.id },
    });
    // A link the seller severed is the seller's decision: it is reviewed again, never auto-approved.
    const severedBySeller = existing?.disconnectedBy === "SELLER" && existing.status !== "INVITED";
    const emailProven = signInEmailMatches && account.emailVerified && !severedBySeller;
    if (existing) {
      if (existing.status === "ACTIVE" && existing.buyerAccountId === buyerAccountId) {
        throw new ConflictException("You are already connected to this seller");
      }
      if (existing.status === "ACTIVE" && existing.buyerAccountId !== buyerAccountId) {
        throw new ConflictException(
          "This customer account is already claimed by another buyer. Contact the seller.",
        );
      }
      // The PENDING branches apply ONLY while ownership is unproven. A buyer whose
      // SIGN-IN email is on the customer record falls through to the ACTIVE upsert below
      // and takes the pending row over — otherwise any stranger's un-proven request would
      // lock the legitimate owner out of self-connecting until the seller declined it.
      if (existing.status === "PENDING_SELLER_APPROVAL" && !emailProven) {
        if (existing.buyerAccountId === buyerAccountId) {
          // Idempotent no-op. No new writes, no re-notification, so a buyer can't spam
          // the seller's bell by resubmitting the same request.
          return {
            message: "Request already pending — the seller will review it soon.",
            linkId: existing.id,
            pending: true,
          };
        }
        throw new ConflictException(
          "This customer account already has a pending request from another buyer. Contact the seller.",
        );
      }
    }

    if (emailProven) {
      // The buyer proved ownership of this email by authenticating with it on the buyer
      // platform. Since the seller already has a customer record with this email, auto-approve
      // the connection immediately — no manual seller review needed. The upsert's `update`
      // path also covers taking over an INVITED row or a pending request (this buyer's own,
      // or a stranger's un-proven one) — the proven owner wins the single link slot.
      const now = new Date();
      const connected = {
        buyerAccountId,
        status: "ACTIVE" as const,
        linkedAt: now,
        inviteToken: null,
        inviteExpiresAt: null,
      };
      let linkId: string;
      if (existing) {
        if (!(await changeLinkIf(this.prisma, existing, connected))) {
          if (retried) throw new ConflictException("This link just changed. Please try again.");
          return this.requestSeller(buyerAccountId, dto, true);
        }
        linkId = existing.id;
      } else {
        linkId = (
          await this.prisma.customerLink.upsert({
            where: { customerId: customer.id },
            create: {
              buyerAccountId,
              customerId: customer.id,
              tenantId: tenant.id,
              status: "ACTIVE",
              linkedAt: now,
            },
            update: connected,
          })
        ).id;
      }

      this.logger.log(
        `BuyerAccount ${buyerAccountId} auto-approved link to tenant ${tenant.id} (customer ${customer.id}) via email match`,
      );

      this.gateway.emitBuyerAutoLinked(tenant.id, {
        customerId: customer.id,
        customerName: customer.businessName,
        buyerName: account.name,
        buyerEmail: account.email,
      });

      return {
        message: "Connected! You can now view your orders and invoices from this seller.",
        linkId,
      };
    }

    // Not proven — this becomes a request the seller must review, not a connection.
    // `update` (rather than a fresh create) when a row already exists — e.g. an
    // INVITED link — so inviteToken/inviteExpiresAt are left untouched and the true
    // invitee's link still works.
    //
    // ONLY an INVITED row keeps its token. Every other status is cleared, so a
    // token-bearing PENDING row provably descends from an outstanding invite: a
    // DISCONNECTED row can still carry the token of an invite the seller revoked (the
    // disconnect writers below clear it now, but rows disconnected before this fix do
    // not), and carrying that into PENDING would make getInviteDetails/acceptInvite
    // honour the revoked link again — and a later decline revert it to INVITED.
    const link = existing
      ? await this.prisma.customerLink.update({
          where: { id: existing.id },
          data:
            existing.status === "INVITED"
              ? { status: "PENDING_SELLER_APPROVAL", buyerAccountId }
              : {
                  status: "PENDING_SELLER_APPROVAL",
                  buyerAccountId,
                  inviteToken: null,
                  inviteExpiresAt: null,
                },
        })
      : // `customerId` is @unique, and two concurrent requests for the same customer both
        // read `existing === null` — upsert so the loser of that race resolves to the same
        // pending row instead of surfacing a raw P2002 as a 500.
        await this.prisma.customerLink.upsert({
          where: { customerId: customer.id },
          create: {
            status: "PENDING_SELLER_APPROVAL",
            buyerAccountId,
            tenantId: tenant.id,
            customerId: customer.id,
          },
          update: { status: "PENDING_SELLER_APPROVAL", buyerAccountId },
        });

    const reviewReason = severedBySeller
      ? "the seller ended this link"
      : signInEmailMatches
        ? "sign-in email matches but is unverified"
        : "sign-in email unproven";
    this.logger.log(
      `BuyerAccount ${buyerAccountId} requested access to customer ${customer.id} at tenant ${tenant.id} (${reviewReason} — pending seller approval)`,
    );

    const tenantConfig = await this.prisma.tenantConfig.findFirst({
      where: { tenantId: tenant.id },
      select: { businessName: true },
    });
    const sellerName = sellerDisplayName(tenantConfig, tenant);

    // Fire-and-forget both notification channels — email delivery must never fail
    // the request the buyer is waiting on.
    void this.notifySellerOfRequest(tenant.id, customer, account.email).catch((err) => {
      this.logger.warn(`Failed to email seller about buyer connect request: ${err}`);
    });
    this.gateway.emitBuyerConnectRequest(tenant.id, {
      customerId: customer.id,
      customerName: customer.businessName,
      buyerName: account.name,
      buyerEmail: account.email,
      requestedAt: new Date().toISOString(),
    });

    // A matching-but-unverified owner gets told the faster path. This leaks nothing:
    // the only way to hit it is signing in with the customer's email, and if that
    // account isn't the customer's, its holder registered it and knows the address.
    const needsEmailVerification = signInEmailMatches && !account.emailVerified && !severedBySeller;
    return {
      message: needsEmailVerification
        ? `Request sent — ${sellerName} will review it. Tip: your sign-in email matches this seller's records, so verifying it (check your inbox for the RouteFlow verification link) connects you instantly.`
        : `Request sent — ${sellerName} will review it. You'll see them in your seller list once approved.`,
      linkId: link.id,
      pending: true,
      ...(needsEmailVerification ? { needsEmailVerification: true } : {}),
    };
  }

  // ─── Operator: disconnect customer from buyer portal ──────────────────────────

  async disconnectPortal(customerId: string, tenantId: string) {
    const { applied, exhausted } = await applyLinkChange(
      this.prisma,
      { customerId, tenantId },
      (l) =>
        l.status === "DISCONNECTED"
          ? null
          : {
              status: "DISCONNECTED",
              disconnectedBy: "SELLER",
              disconnectedAt: new Date(),
              // Disconnecting revokes the link — burn any outstanding invite token with it,
              // so it can never be redeemed or revived by a later connect request.
              inviteToken: null,
              inviteExpiresAt: null,
            },
    );
    if (exhausted) throw new ConflictException("This link just changed. Please try again.");
    if (!applied) return { message: "Customer is not connected to the buyer portal" };

    this.logger.log(`Operator disconnected customer ${customerId} from buyer portal`);
    return { message: "Customer disconnected from buyer portal. All business data preserved." };
  }

  // ─── Operator: get portal status ─────────────────────────────────────────────

  async getPortalStatus(customerId: string, tenantId: string) {
    const link = await this.prisma.customerLink.findFirst({
      where: { customerId, tenantId },
      include: {
        buyerAccount: { select: { id: true, email: true, name: true, createdAt: true } },
      },
    });

    if (!link) return { status: "NOT_INVITED", link: null };

    return {
      status: link.status,
      inviteMethod: link.inviteMethod,
      inviteExpiresAt: link.inviteExpiresAt,
      linkedAt: link.linkedAt,
      disconnectedAt: link.disconnectedAt,
      disconnectedBy: link.disconnectedBy,
      buyerAccount: link.status === "ACTIVE" ? link.buyerAccount : null,
    };
  }

  // ─── Operator: approve buyer seller request ───────────────────────────────────

  async approveBuyerRequest(customerId: string, tenantId: string) {
    const link = await this.prisma.customerLink.findFirst({
      where: { customerId, tenantId, status: "PENDING_SELLER_APPROVAL" },
    });
    if (!link) throw new NotFoundException("No pending buyer request found");

    // Approving consumes the slot — any invite token the pending row inherited is spent.
    const approved = await changeLinkIf(this.prisma, link, {
      status: "ACTIVE",
      linkedAt: new Date(),
      inviteToken: null,
      inviteExpiresAt: null,
      disconnectedBy: null,
      disconnectedAt: null,
    });
    if (!approved) throw new ConflictException("This request is no longer pending");

    return { message: "Buyer connection approved" };
  }

  // ─── Buyer: disconnect self from a seller ────────────────────────────────────

  async disconnectSelf(buyerAccountId: string, tenantSlug: string) {
    const tenant = await this.prisma.tenant.findUnique({ where: { slug: tenantSlug } });
    if (!tenant) throw new NotFoundException("Seller not found");

    const { applied, exhausted } = await applyLinkChange(
      this.prisma,
      { buyerAccountId, tenantId: tenant.id },
      (l) =>
        l.status === "DISCONNECTED"
          ? null
          : {
              status: "DISCONNECTED",
              // A pending request on a link the seller ended keeps the seller's marker.
              disconnectedBy:
                l.status === "PENDING_SELLER_APPROVAL" && l.disconnectedBy === "SELLER"
                  ? "SELLER"
                  : "BUYER",
              disconnectedAt: new Date(),
              // See disconnectPortal: a severed link must not leave a redeemable token behind.
              inviteToken: null,
              inviteExpiresAt: null,
            },
    );
    if (exhausted) throw new ConflictException("This link just changed. Please try again.");
    if (!applied) return { message: "Not connected to this seller" };

    return { message: "Disconnected from seller. Your order history remains accessible to them." };
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────────

  private async notifySellerOfRequest(
    tenantId: string,
    customer: { businessName: string; email: string | null },
    requestEmail: string,
  ) {
    // Get all operator users for this tenant to notify them
    const operators = await this.prisma.user.findMany({
      where: { tenantId, role: { in: ["OPERATOR", "TENANT_ADMIN"] }, status: "ACTIVE" },
      select: { email: true },
    });

    const tenantConfig = await this.prisma.tenantConfig.findFirst({
      where: { tenantId },
      select: { businessName: true },
    });
    const sellerName = sellerDisplayName(tenantConfig, null, "Your business");

    for (const op of operators.filter((o) => o.email)) {
      await this.emailService
        .send({
          tenantId: tenantId,
          to: op.email,
          subject: `Buyer portal connection request from ${requestEmail}`,
          html:
            emailParagraph(
              `A buyer with email <strong>${escapeHtml(requestEmail)}</strong> has requested to connect with your customer account <strong>${escapeHtml(customer.businessName)}</strong>.`,
            ) +
            emailParagraph(
              "Log in to RouteFlow to approve or decline this request from the customer's portal status page.",
            ),
          text:
            `A buyer with email ${requestEmail} has requested to connect with your customer account ${customer.businessName}.\n\n` +
            "Log in to RouteFlow to approve or decline this request from the customer's portal status page.",
          layout: {
            heading: "New buyer connection request",
            footerNote: "You are getting this because you are an operator on this workspace.",
          },
        })
        .catch(() => {});
    }
  }
}
