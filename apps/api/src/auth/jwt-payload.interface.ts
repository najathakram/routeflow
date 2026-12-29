import { UserRole, UserStatus } from "@prisma/client";
import type { AccessLimit } from "./access/invoices-only";

export interface JwtPayload {
  sub: string;
  username: string;
  role: UserRole;
  status: UserStatus;
  forcePasswordChange: boolean;
  tenantId: string | null;
  tenantSlug: string | null;
  isAdmin?: boolean;
  canActAsDriver?: boolean;
  /**
   * Whether the account has a usable password (false for Google-only users).
   * Rendering hint only — it goes stale if the password changes elsewhere;
   * GET /users/me is the authoritative fresh read, and the server re-checks
   * the DB before any password mutation.
   */
  hasPassword?: boolean;
  /** Present only on impersonation tokens issued by platform admins. */
  impersonatedBy?: string;
  /**
   * `"BUYER"` on the buyer-portal principal and on every pseudo-user built for a buyer's request
   * (`makePseudoUser`): the selling-restrictions channel reads it (`restrictionChannelForPrincipal`),
   * so a buyer route that overrides `role` (e.g. OPERATOR, to skip a userId lookup) is still the
   * BUYER_PORTAL channel. Tenant tokens never carry it.
   */
  type?: "BUYER";
  /** W-3531: set on the request by AccessInterceptor for an operator with a ready-made access; never in a token. */
  access?: AccessLimit;
  // ─── Plans & Billing entitlement snapshot (client renders gates; server re-resolves) ───
  /** Plan key: STARTER | TEAM | BUSINESS | ENTERPRISE. */
  plan?: string;
  /** Granted feature-flag keys. */
  flags?: string[];
  /** Active add-on SKU codes. */
  addons?: string[];
  /** Included seat cap (null = unlimited). */
  seats?: number | null;
  /** Trial end ISO timestamp, if in trial. */
  trialEnds?: string | null;
}
