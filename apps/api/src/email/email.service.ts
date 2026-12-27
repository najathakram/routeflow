import { logRecipient, redactAddresses } from "./redact-addresses";
import {
  CC_REFUSAL_TEXT,
  ccReachedTransport,
  ccRowAddress,
  isRecipientRefusal,
  newCcLedger,
  screenCc,
  settleCcAccepted,
  settleCcRest,
  settleCcSent,
  type CcLedger,
  type CcOutcome,
  type CcScreen,
  type CcSent,
} from "./email-cc";
import {
  MAIL_WALL_HOLD_CODE,
  MAIL_WALL_UNCHECKED_CODE,
  MAIL_WALL_WOULD_HOLD,
  decideRecipientWall,
  readMailWall,
} from "./recipient-wall";
import {
  DELIVERY_REF_HEADER,
  classifyFallbackReason,
  newDeliveryRefToken,
  type EmailFallbackClass,
  type EmailRoute,
} from "./bounces/email-bounce-keys";
import { BadRequestException, Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Resend } from "resend";
import * as nodemailer from "nodemailer";
import { PrismaService } from "../prisma/prisma.service";
import { EncryptionService } from "../common/encryption.service";
import { isInternalEmail } from "../common/internal-email";
import { MailboxSendService } from "./mailbox/mailbox-send.service";
import {
  EmailDeliveryService,
  sanitizeDeliveryError,
  type EmailDeliveryContext,
} from "./email-delivery.service";
import { mailboxRevokedCopy } from "./mailbox/mailbox-alert.copy";
import { SystemConfigService } from "../system-config/system-config.service";
import { BRAND } from "../common/brand";
import { escapeHtml, safeLinkHref } from "../common/html-escape";
import { DUE_DIGEST_ENTITY_TYPE } from "../invoices/due-alert-rules";
import {
  buildInvoiceDueDigestEmail,
  dueDigestSubject,
  type DueDigestRow,
} from "./invoice-due-digest-email";
import {
  BRAND_NAVY,
  BRAND_TEAL,
  BRAND_CLOUD,
  BRAND_STEEL,
  BRAND_WHITE,
  brandHeaderHtml,
  EMAIL_LAYOUT_MARKER,
  endSentence,
  renderBrandButton,
  emailParagraph,
  headerSafeSubject,
  htmlToPlainText,
  renderBrandedEmail,
  renderEmailLayout,
  tenantHeaderHtml,
  isLayoutHtml,
  wrapUnbrandedHtml,
  type EmailLayoutSpec,
  type EmailLook,
} from "./email-layout";

export { endSentence, renderBrandedEmail, tenantHeaderHtml };
// F03/R9: ONE original-price display decision shared with the PDF, so the two
// customer-facing documents of the same send can never disagree (a pure helper —
// no Nest/module coupling, and unlike ./invoice-pdf-template it is not mocked
// away under Jest). B653: qtyCellText is the SAME per-line qty-text decision, now
// shared with the email too — one formatter, never a second copy of the same
// boxes/pieces/unitLabel display logic.
import { showOriginalPrice, qtyCellText } from "../invoices/invoice-pdf-item";
import { emailCategorySummary, emailSectionParts } from "./invoice-email-sections";
import {
  baseUnitSuffix,
  formatInvoiceLineCounts,
  formatPerBaseUnitPrice,
  type PerBaseUnitPrice,
} from "@routeflow/pricing";
import { sellerDisplayName } from "../common/seller-display-name";
import type { InvoiceAccountRow } from "@routeflow/types";

// F6-001: SSRF guard — block private/loopback/metadata IPs as SMTP hosts.
// Tenants control smtpHost; without this guard they could point it at
// 169.254.169.254 (cloud metadata), 127.x, or internal network hosts.
const SSRF_BLOCKED_PATTERNS = [
  /^127\./, // loopback
  /^0\./, // this-network
  /^10\./, // RFC1918 class A
  /^172\.(1[6-9]|2\d|3[01])\./, // RFC1918 class B
  /^192\.168\./, // RFC1918 class C
  /^169\.254\./, // link-local / cloud metadata endpoint
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, // CGNAT
  /^::1$/, // IPv6 loopback
  /^fc00:/i, // IPv6 unique-local
  /^fe80:/i, // IPv6 link-local
];
const BLOCKED_SMTP_HOSTNAMES = new Set([
  "localhost",
  "metadata.google.internal",
  "metadata.gce.internal",
  "169.254.169.254",
  "100.100.100.200",
]);
const ALLOWED_SMTP_PORTS = new Set([25, 465, 587, 2525]);

function assertSafeSmtpEndpoint(host: string, port: number): void {
  const h = host.toLowerCase().trim();
  if (BLOCKED_SMTP_HOSTNAMES.has(h)) {
    throw new BadRequestException("SMTP host is not permitted");
  }
  for (const pattern of SSRF_BLOCKED_PATTERNS) {
    if (pattern.test(h)) {
      throw new BadRequestException("SMTP host is not permitted");
    }
  }
  if (!ALLOWED_SMTP_PORTS.has(port)) {
    throw new BadRequestException(
      `SMTP port ${port} is not permitted. Allowed ports: 25, 465, 587, 2525`,
    );
  }
}

/**
 * A PERSONAL Microsoft mailbox (Outlook.com/Hotmail/Live/MSN), as opposed to a business
 * Microsoft 365 one. Microsoft permanently ended basic (password) auth for consumer
 * mailboxes on 2026-04-30 — OAuth only — so SMTP+password can never work for these, and
 * no admin setting changes that. Detected from the consumer submission host OR the
 * address domain, because operators routinely enter an @outlook.com address against
 * smtp.office365.com (our own preset used to invite exactly that).
 */
function isConsumerMicrosoftMailbox(host: string, user?: string): boolean {
  if (host.includes("smtp-mail.outlook.com")) return true;
  return /@(outlook|hotmail|live|msn)\./i.test(user ?? "");
}

/**
 * Translate a raw SMTP failure into plain-language, provider-aware guidance the
 * operator can act on. Exported for tests. The raw error is logged by the caller —
 * this string is what the settings UI shows, so it must say what to DO, not just
 * what happened. Keyed on the well-known responses of the providers tenants
 * actually use (Gmail app-passwords, Microsoft 365's disabled-by-default SMTP
 * auth) with sensible fallbacks for connection/TLS problems.
 */
export function mapSmtpError(
  err: { message?: string; code?: string; responseCode?: number } | null | undefined,
  host: string,
  port: number,
  /**
   * The mailbox being authenticated, when known. A personal Outlook.com/Hotmail/Live/MSN
   * address is UNFIXABLE over SMTP+password (Microsoft ended basic auth for consumer
   * mailboxes on 2026-04-30, OAuth only), but it's indistinguishable from a business
   * Microsoft 365 mailbox by host alone — both are commonly entered against
   * smtp.office365.com. Without this the operator is told to go ask an admin to tick a
   * box that will never help them.
   */
  user?: string,
): string {
  const msg = err?.message ?? "";
  const code = err?.code ?? "";
  const lower = msg.toLowerCase();
  const h = (host ?? "").toLowerCase();

  // Microsoft 365 / Outlook (incl. GoDaddy-M365): SMTP AUTH is disabled by default.
  if (lower.includes("smtpclientauthentication is disabled") || msg.includes("5.7.139")) {
    return (
      "Microsoft 365 is blocking SMTP sign-in for this mailbox (it's off by default). " +
      "An admin must enable 'Authenticated SMTP' for the mailbox: Microsoft 365 admin center → " +
      "Users → Active users → select the user → Mail → Manage email apps → tick 'Authenticated SMTP'. " +
      "Wait a few minutes, then test again."
    );
  }
  if (lower.includes("basic authentication is disabled") || lower.includes("basic auth")) {
    return (
      "This mailbox has basic (password) sign-in disabled. For a BUSINESS Microsoft 365 mailbox an admin " +
      "can enable 'Authenticated SMTP' for it (and must turn off tenant security defaults). For a PERSONAL " +
      "Outlook.com/Hotmail/Live/MSN address there is no fix — Microsoft ended password sign-in for those on " +
      "30 April 2026 and now requires OAuth, so send from Gmail or another SMTP provider instead."
    );
  }

  // STARTTLS unavailable on port 587 with requireTLS set: nodemailer either fails the
  // EHLO ("does not support required STARTTLS") or the STARTTLS command itself (code
  // ETLS). Either way the server can't do the upgrade we now insist on — checked BEFORE
  // the generic certificate/ssl/tls fallback below, since that fallback's substring
  // match on "tls" would otherwise swallow this case under a less actionable message.
  if (code === "ETLS" || lower.includes("starttls")) {
    return (
      "The mail server didn't offer a secure connection on port 587 — check the host, or use " +
      "port 465 with the secure toggle ON."
    );
  }

  // Gmail: normal passwords are always rejected — an App Password is required.
  if (lower.includes("application-specific password") || msg.includes("5.7.9")) {
    return (
      "Google rejected this password because Gmail requires an App Password for SMTP (your normal " +
      "password won't work). Turn on 2-Step Verification, then create one at " +
      "myaccount.google.com/apppasswords and paste the 16-character code here."
    );
  }
  if (code === "EAUTH" || msg.includes("535") || lower.includes("password not accepted")) {
    const hint = h.includes("gmail")
      ? " Gmail needs an App Password (myaccount.google.com/apppasswords), not your normal password."
      : isConsumerMicrosoftMailbox(h, user)
        ? " Personal Outlook.com/Hotmail/Live/MSN addresses can no longer send over SMTP with a password — " +
          "Microsoft ended that on 30 April 2026 and now requires OAuth. Send from Gmail or another SMTP provider instead."
        : h.includes("office365") || h.includes("outlook")
          ? " For a business Microsoft 365 mailbox, an admin must enable 'Authenticated SMTP' for it and turn off tenant security defaults."
          : "";
    return `The email address or password wasn't accepted by the mail server.${hint} Double-check both and try again.`;
  }

  // Connection-level problems: wrong host, wrong port, or a TLS mismatch.
  if (code === "EDNS" || code === "ENOTFOUND" || lower.includes("getaddrinfo")) {
    return `The mail server "${host}" couldn't be found — check the SMTP host name.`;
  }
  if (
    code === "ETIMEDOUT" ||
    code === "ESOCKET" ||
    code === "ECONNECTION" ||
    code === "ECONNREFUSED" ||
    lower.includes("timeout")
  ) {
    return (
      `Couldn't reach ${host}:${port}. Check the host and port — the usual pairs are ` +
      "port 587 with the secure toggle OFF (STARTTLS) or port 465 with it ON (SSL)."
    );
  }
  if (lower.includes("certificate") || lower.includes("ssl") || lower.includes("tls")) {
    return (
      "Secure-connection mismatch with the mail server. Try port 587 with the secure toggle OFF, " +
      "or port 465 with it ON."
    );
  }

  // Fallback for uncovered codes (EHOSTUNREACH, ENETUNREACH, ECONNRESET, …). Node embeds
  // the RESOLVED ip:port in these messages (e.g. "connect EHOSTUNREACH 10.0.1.4:587"); since
  // the tenant controls the host, this endpoint must not become an internal-network probe
  // that echoes back resolved private IPs — redact any address literal before surfacing it.
  const safe = redactAddresses(msg);
  return safe ? `The mail server refused the connection: ${safe}` : "The connection test failed.";
}

export { redactAddresses };

/** Platform-level Google Workspace SMTP config (B452, owner ruling 2026-09-16). */
interface PlatformSmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
}

/** The argument of the transport chain (and of the public `send`, which adds `delivery`). */
export type EmailSendParams = {
  to: string;
  subject: string;
  html: string;
  replyTo?: string;
  /** Plain-text alternative (added independently by both N1 and N3 — same field,
   *  reconciled on merge). Both nodemailer and Resend accept it alongside `html`;
   *  email clients that can't/won't render HTML fall back to this. Optional so every
   *  EXISTING caller is unaffected — a transport that doesn't get one just sends
   *  HTML-only, same as before this field existed. */
  text?: string;
  /**
   * W-1163: `html` is a body fragment (every dynamic value escaped) and this is how it is dressed:
   * the send composes it in the tenant's look. A tenant's own mail (statements, orders, invites to
   * its buyers) uses this instead of building a document of its own.
   */
  layout?: EmailLayoutSpec;
  /**
   * email-connect-google PR-3 (security review Phase 2): `"platform"` DELEGATES the whole
   * send to `sendPlatform()` — bare platform From, no tenant Reply-To, no tenant domain, no
   * connected mailbox, no tenant SMTP. Security/platform mail (invites, password reset/set,
   * verification, new-device, email/role-change notices) must never leave from a tenant's
   * own mailbox or SMTP server, or carry a tenant's own branding. Every EXISTING caller
   * omits this (defaults to tenant-eligible), so no prior behavior changes except for the
   * specific call sites migrated to `"platform"`.
   */
  senderClass?: "tenant" | "platform";
  /**
   * Files to attach (invoice PDF today). Threaded through every transport this
   * method can reach (mailbox, tenant SMTP, platform SMTP, Resend) — nodemailer and
   * Resend both accept this exact `{filename, content, contentType}` shape. Omitted
   * by every EXISTING caller, so no prior behavior changes for anything but the new
   * invoice-attachment callers.
   */
  attachments?: { filename: string; content: Buffer; contentType?: string }[];
  /**
   * IF-8a (section 11.4): visible CC addresses, at most EMAIL_CC_MAX. Each passes the checks To gets before any
   * transport; a refused one is dropped and recorded, never blocking the customer. Absent or empty = no cc.
   */
  cc?: string[];
};

/** What a platform send resolves to. */
export type PlatformSendResult = {
  delivered: boolean;
  transport: "smtp" | "resend" | "none";
  route?: EmailRoute;
  id?: string;
  error?: string;
  /** W-1464: set only when the mail wall held the send. */
  holdCode?: typeof MAIL_WALL_HOLD_CODE | typeof MAIL_WALL_UNCHECKED_CODE;
};

/** What a send resolves to. */
export type EmailSendResult = {
  delivered: boolean;
  transport: "mailbox" | "smtp" | "resend" | "none";
  id?: string;
  error?: string;
  /**
   * The mapped, plain-language SMTP diagnostic — set whenever the tenant's OWN SMTP
   * attempt failed, in EVERY branch that follows the catch (Resend rescue, Resend
   * rejection, no-transport). This is what lets a Resend-rescued send still tell the
   * operator their own mail is broken instead of quietly looking fine.
   */
  smtpFallbackReason?: string;
  /**
   * The bare platform address actually used, set alongside `smtpFallbackReason` on a
   * Resend rescue — the From identity silently changed from the tenant's own mailbox
   * to the platform address, and that's part of the disclosure, not a footnote.
   */
  fromAddress?: string;
  /**
   * W-1286 (SA-1202 C5): where the send actually left from. `transport` keeps its values for today's readers and is
   * never the route (both SMTP paths say "smtp"). A tenant-server failure that falls back reports `platform-smtp`.
   */
  route?: EmailRoute;
  /** C29: why a tenant-server send fell back, as a class only (never provider text). Set on the fallback's result. */
  fallbackReason?: EmailFallbackClass;
  /** W-1464: set only when the mail wall held the send (a Test business, recipient not on its list). The web maps the code to its own words. */
  holdCode?: typeof MAIL_WALL_HOLD_CODE | typeof MAIL_WALL_UNCHECKED_CODE;
  /**
   * IF-8b (R-1766 MF1): set only on a send that asked for CC. The CC addresses a server actually took, in the order
   * asked: empty when every one was refused or dropped (screen, wall, or a retry without CC) or the message did not go.
   * A caller names these as copied, never the list it asked for.
   */
  ccDelivered?: string[];
};

/** IF-8b: the result with the CC addresses that went (only when the send asked for CC; none when the message failed). */
function withCcDelivered(
  result: EmailSendResult,
  asked: string[] | undefined,
  sent: CcSent[],
): EmailSendResult {
  if (!asked || asked.length === 0) return result;
  return { ...result, ccDelivered: result.delivered ? sent.map((s) => s.address) : [] };
}

/** IF-8a: what one send did with its CC list. `attempts` counts the customer's tries (2 after a retry without CC). */
type CcSendOutcome = {
  result: EmailSendResult;
  attempts: number;
  ccSent: CcSent[];
  ccFailed: CcOutcome[];
};

@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);
  private readonly resend: Resend | null;
  /**
   * Platform-level SMTP (Google Workspace mailbox), set from SMTP_HOST/PORT/SECURE/
   * USER/PASS. This is the platform transport per the owner's 2026-09-16 ruling
   * ("the platform's mail is on Google, not Resend") — selected instead of Resend
   * whenever SMTP_HOST is set; Resend remains an alternative for when it isn't.
   * The two are never both active for the same send (see constructor).
   */
  private readonly platformSmtp: PlatformSmtpConfig | null;
  private readonly platformFrom: string;

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly encryption: EncryptionService,
    private readonly mailboxSend: MailboxSendService,
    // WS4: best-effort audit rows for sends that carry a `delivery` context.
    private readonly deliveries: EmailDeliveryService,
    private readonly systemConfig: SystemConfigService,
  ) {
    const apiKey = this.config.get<string>("RESEND_API_KEY");

    // Platform SMTP requires ALL THREE of host/user/pass — a partial config (e.g. an
    // env var typo dropping SMTP_USER) must never half-activate: previously `SMTP_HOST`
    // alone was enough to disable Resend and report "configured" while every real send
    // 535'd on empty credentials. `smtpFullyConfigured` gates BOTH which transport wins
    // below AND the EMAIL_FROM derivation right after it.
    const smtpHost = this.config.get<string>("SMTP_HOST");
    const smtpUser = this.config.get<string>("SMTP_USER");
    const smtpPass = this.config.get<string>("SMTP_PASS");
    const smtpFullyConfigured = !!(smtpHost && smtpUser && smtpPass);
    if (smtpHost && !smtpFullyConfigured) {
      this.logger.error(
        "SMTP_HOST is set but SMTP_USER/SMTP_PASS are missing — ignoring platform SMTP " +
          "and falling back to Resend (or logging-only if that isn't set either).",
      );
    }

    // Platform verified sending address. With platform SMTP this MUST be the
    // authenticated Google Workspace mailbox (SMTP_USER); with Resend it must be on a
    // domain verified in Resend. Per-tenant sends swap the display name for the
    // tenant's business name and set Reply-To to the tenant's own email (see
    // getResendFrom/getReplyTo/getTenantFromAddress/getPlatformSmtpFrom). If platform
    // SMTP is active but EMAIL_FROM was never set, defaulting to the Resend-shaped
    // literal would send from an address that doesn't match the authenticated mailbox
    // — a guaranteed SPF/DKIM misalignment — so derive it from SMTP_USER instead.
    const rawEmailFrom = this.config.get<string>("EMAIL_FROM");
    if (smtpFullyConfigured && !rawEmailFrom) {
      this.platformFrom = `${BRAND.name} <${smtpUser}>`;
      this.logger.error(
        `EMAIL_FROM is not set while platform SMTP is configured — using the authenticated ` +
          `mailbox (${smtpUser}) as the sender so SPF/DKIM stay aligned. Set EMAIL_FROM ` +
          "explicitly to control the sender address.",
      );
    } else {
      // The display name is the brand's; only the address comes from the env (a bare address or a
      // `Name <address>` value both work), so the sender name can never drift from the brand.
      this.platformFrom = `${BRAND.name} <${this.addressOf(rawEmailFrom ?? "invoices@send.routeflow.info")}>`;
    }

    if (smtpFullyConfigured) {
      // Platform SMTP wins when fully configured — never run both transports for the
      // same platform send.
      this.platformSmtp = {
        host: smtpHost!,
        port: this.parseSmtpPort(this.config.get<string>("SMTP_PORT")),
        secure: this.parseSmtpSecure(this.config.get<string>("SMTP_SECURE")),
        user: smtpUser!,
        pass: smtpPass!,
      };
      this.resend = null;
      this.logger.log("Email service initialised (platform SMTP)");
    } else if (apiKey) {
      this.platformSmtp = null;
      this.resend = new Resend(apiKey);
      this.logger.log("Email service initialised (Resend)");
    } else {
      this.platformSmtp = null;
      this.resend = null;
      this.logger.warn(
        "Neither SMTP_HOST nor RESEND_API_KEY is set — emails will be logged only. " +
          "Set one to enable real platform delivery.",
      );
    }
  }

  /** SMTP_PORT parsing shared with check-email-sender.mjs: any positive integer, else 587. */
  private parseSmtpPort(raw: string | undefined): number {
    const n = Number(raw);
    return Number.isInteger(n) && n > 0 ? n : 587;
  }

  /** SMTP_SECURE parsing shared with check-email-sender.mjs: true/1/yes, case-insensitive. */
  private parseSmtpSecure(raw: string | undefined): boolean {
    return /^(true|1|yes)$/i.test(raw ?? "");
  }

  /**
   * Strip characters that could break out of a `Name <addr>` From/Reply-To
   * header. `\r`/`\n` are the CRLF-injection vector — a tenant business name
   * containing them could otherwise smuggle a second header (e.g. a forged
   * `Bcc:`) into the raw message; `["<>]` guard the `Name <addr>` quoting
   * itself.
   */
  private sanitizeDisplayName(name: string): string {
    return name
      .replace(/["<>]/g, "")
      .replace(/[\r\n]+/g, " ")
      .trim();
  }

  /**
   * "Good enough" syntactic email check (not a full RFC 5322 grammar) — gates
   * whether a value is safe to place bare in a From `addr-spec`. Exists
   * because `smtpUser` (an SMTP AUTH username) is not guaranteed to be an
   * email address at all: SendGrid's literal `"apikey"`, an AWS SES access-
   * key id, etc. Excludes whitespace outright, so a CRLF/space that survived
   * `sanitizeDisplayName` (folded to a single space, not removed) still fails
   * here (B468).
   */
  private isPlausibleEmailAddress(value: string): boolean {
    return /^[^\s<>"';,\\]+@[^\s<>"';,\\]+\.[^\s<>"';,\\]+$/.test(value);
  }

  /**
   * Build a nodemailer transport with the shared fail-fast timeouts + fail-secure
   * STARTTLS behaviour used by every SMTP send path (tenant SMTP, platform SMTP).
   * `mapSmtpError`'s provider-aware guidance (Gmail app-passwords, M365 Authenticated
   * SMTP, …) is applied by each caller's catch block, not here.
   */
  private createSendTransport(
    host: string,
    port: number,
    secure: boolean,
    user: string,
    pass: string,
  ) {
    return nodemailer.createTransport({
      host,
      port,
      secure,
      // A 587 server that won't offer STARTTLS would otherwise hand the password
      // over in cleartext — refuse instead of silently degrading.
      requireTLS: port === 587 && !secure,
      auth: { user, pass },
      // Fail fast — invoice send/download UX awaits this round-trip.
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000,
      dnsTimeout: 10_000,
    });
  }

  // ─── Per-tenant SMTP helpers ───────────────────────────────────────────────

  /** AES-256-GCM storage shape (EncryptionService): IV_HEX:TAG_HEX:CIPHERTEXT_B64. */
  private static readonly ENCRYPTED_FORMAT = /^[0-9a-f]{32}:[0-9a-f]{32}:[A-Za-z0-9+/=]+$/;

  /** Decrypt a stored secret, passing through legacy plaintext (pre-F5-004 rows). */
  private decryptStoredSecret(value: string | null | undefined): string | null {
    if (!value) return null;
    if (!EmailService.ENCRYPTED_FORMAT.test(value)) return value; // legacy plaintext
    try {
      return this.encryption.decrypt(value);
    } catch {
      this.logger.error("Failed to decrypt a stored SMTP secret");
      return null;
    }
  }

  /**
   * Resolve the tenant's SMTP config. Reads the **Settings → Email** store first
   * (`SystemConfig` `email.*`, which the operator UI writes and its Test button
   * probes), then falls back to the legacy `TenantConfig` SMTP columns. Returns null
   * when neither is fully configured (host + user + password). This is the wiring
   * fix: previously the sender only read `TenantConfig`, so configuring SMTP through
   * the visible settings tab had zero effect on real delivery.
   */
  private async getTenantEmailConfig(): Promise<{
    host: string;
    port: number;
    secure: boolean;
    user: string;
    pass: string;
    fromName: string | null;
    fromEmail: string | null;
  } | null> {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) return null;

    // 1. SystemConfig `email.*` (the Settings → Email tab).
    const rows = await this.prisma
      .forTenant()
      .systemConfig.findMany({ where: { key: { startsWith: "email." } } });
    if (rows.length) {
      const m = Object.fromEntries(rows.map((r: any) => [r.key, r.value])) as Record<
        string,
        string
      >;
      const host = m["email.smtpHost"]?.trim();
      const user = m["email.smtpUser"]?.trim();
      const pass = this.decryptStoredSecret(m["email.smtpPassword"]);
      if (host && user && pass) {
        return {
          host,
          user,
          pass,
          port: m["email.smtpPort"] ? parseInt(m["email.smtpPort"], 10) : 587,
          secure: m["email.smtpSecure"] === "true",
          fromName: m["email.fromName"]?.trim() || null,
          fromEmail: m["email.fromEmail"]?.trim() || null,
        };
      }
    }

    // 2. Legacy TenantConfig SMTP columns (backward compat).
    const cfg = await this.prisma.tenantConfig.findFirst({ where: { tenantId } });
    if (cfg?.smtpHost && cfg.smtpUser && cfg.smtpPassword) {
      const pass = this.decryptStoredSecret(cfg.smtpPassword);
      if (pass) {
        return {
          host: cfg.smtpHost,
          user: cfg.smtpUser,
          pass,
          port: cfg.smtpPort ?? 587,
          secure: cfg.smtpSecure,
          fromName: cfg.smtpFromName ?? null,
          fromEmail: cfg.smtpFromEmail ?? null,
        };
      }
    }
    return null;
  }

  /**
   * Is real email delivery available for the current tenant? True when a platform
   * transport (SMTP or Resend) is configured OR the tenant has SMTP set. The
   * invoice send + settings surfaces use this to warn/guide BEFORE claiming an
   * email went out.
   */
  async isEmailConfigured(): Promise<boolean> {
    if (this.resend || this.platformSmtp) return true;
    return (await this.getTenantEmailConfig()) != null;
  }

  /**
   * The From header for a tenant's email sent via the TENANT'S OWN SMTP
   * transport, when no `smtpFromEmail` is configured. `smtpUser` — the
   * mailbox the tenant's SMTP server actually authenticated as — is the
   * fallback address, NOT the platform's: the message is physically
   * transmitted through the tenant's own mail server, so claiming the
   * platform's `EMAIL_FROM` address here is exactly the SPF/DKIM/DMARC
   * misalignment those checks exist to catch (B452 followups (c) — this
   * used to fall back to the platform's verified address; before that, an
   * even worse hard-coded noreply address on a domain the platform
   * does not even own).
   *
   * B468: `smtpUser` is an SMTP AUTH username, not guaranteed to be an email
   * address (SendGrid's literal `"apikey"`, an AWS SES key id) — and even
   * when it looks address-shaped it's operator input, so it gets the exact
   * same sanitization pass as businessName before it can reach a From
   * header. Returns null (never throws) when no usable address survives —
   * the caller reports a clean "not sent", not a broken From.
   */
  private async getTenantFromAddress(smtpUser: string): Promise<string | null> {
    const sanitizedUser = this.sanitizeDisplayName(smtpUser);
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) return this.isPlausibleEmailAddress(sanitizedUser) ? sanitizedUser : null;

    const cfg = await this.prisma.tenantConfig.findFirst({ where: { tenantId } });
    if (cfg?.smtpFromEmail) {
      return cfg.smtpFromName ? `${cfg.smtpFromName} <${cfg.smtpFromEmail}>` : cfg.smtpFromEmail;
    }
    if (!this.isPlausibleEmailAddress(sanitizedUser)) return null;
    // The name is sanitized — an unescaped businessName here is a From-header
    // injection vector (e.g. `Acme <evil@attacker.com>` becomes the real From).
    const businessName = cfg?.businessName ? this.sanitizeDisplayName(cfg.businessName) : "";
    return businessName ? `${businessName} <${sanitizedUser}>` : sanitizedUser;
  }

  /**
   * The From header for a tenant's email sent via the PLATFORM SMTP transport:
   * `"<Business Name> via <platform name>" <authenticated platform mailbox>`. Unlike Resend,
   * platform SMTP is a single authenticated Google Workspace mailbox — a tenant's
   * verified own-domain (Resend domains API) cannot be used here, only the display
   * name changes; the address is always the authenticated mailbox so SPF/DKIM/DMARC
   * alignment holds. Used when a tenant has no SMTP of their own configured, so the
   * platform sends on their behalf — mirrors getResendFrom()'s branding but without
   * the Resend-only own-domain lookup.
   */
  private async getPlatformSmtpFrom(): Promise<string> {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) return this.platformFrom;
    const cfg = await this.prisma.tenantConfig.findFirst({ where: { tenantId } });
    const businessName = cfg?.businessName ? this.sanitizeDisplayName(cfg.businessName) : "";
    return businessName
      ? `${businessName} via ${BRAND.name} <${this.addressOf(this.platformFrom)}>`
      : this.platformFrom;
  }

  /**
   * The tenant's display name for outbound email, the platform's name when there's no
   * tenant context or no businessName configured. Public (N1) — EmailChannelProvider
   * (the messaging engine's EMAIL transport) calls this to brand order-status/POD
   * notification emails the same way invoice emails are branded, rather than
   * hard-coding the platform's name for every tenant.
   */
  async getTenantBusinessName(): Promise<string> {
    return (await this.tenantNameOrNull()) ?? BRAND.name;
  }

  /** The tenant's configured name, or null (no tenant context, or none configured). */
  private async tenantNameOrNull(): Promise<string | null> {
    const look = await this.tenantLook();
    return look.kind === "tenant" ? look.name : null;
  }

  /**
   * The look of this tenant's own mail (W-1163): its name, its logo (through the public logo
   * route, so a mail client can load it without a login) and its brand colour. A tenant with no
   * configured name, or no tenant context at all, gets the neutral look: never the platform's.
   * No logo when `API_PUBLIC_URL` is unset.
   */
  async tenantLook(): Promise<EmailLook> {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) return { kind: "neutral" };
    const cfg = await this.prisma.tenantConfig.findFirst({ where: { tenantId } });
    const name = sellerDisplayName(cfg, null);
    if (!name) return { kind: "neutral" };
    const apiUrl = this.config.get<string>("API_PUBLIC_URL")?.replace(/\/+$/, "");
    let logoUrl: string | null = null;
    if (cfg?.logoKey && apiUrl) {
      const tenant = await this.prisma.tenant.findUnique({
        where: { id: tenantId },
        select: { slug: true },
      });
      if (tenant?.slug) {
        logoUrl = `${apiUrl}/api/v1/public/tenants/${encodeURIComponent(tenant.slug)}/logo`;
      }
    }
    return { kind: "tenant", name, logoUrl, color: cfg?.primaryColor ?? null };
  }

  /**
   * A sender that hands over a body fragment plus a `layout` spec gets it composed here, in the
   * tenant's look: the one place a tenant's mail meets the layout.
   */
  private async composeLayout<T extends { html: string; text?: string; layout?: EmailLayoutSpec }>(
    params: T,
  ): Promise<T> {
    const { layout } = params;
    if (!layout) return params;
    const { html, text } = renderEmailLayout({
      look: await this.tenantLook(),
      heading: layout.heading,
      preheader: layout.preheader,
      bodyHtml: params.html,
      bodyText: [params.text ?? htmlToPlainText(params.html)],
      cta: layout.cta,
      footerNote: layout.footerNote,
    });
    return { ...params, html, text, layout: undefined };
  }

  /**
   * The layout guard (W-1163): html that reaches a transport outside the shared layout is logged
   * as an ERROR (the inventory spec keeps a sender from relying on this) and a bare fragment is
   * wrapped. A full document is left as built: re-wrapping would nest two headers and footers.
   * A tenant-scoped send gets that tenant's look, any other a neutral one. Never the platform's
   * name on a tenant's mail, not even when the tenant has no configured name.
   */
  private async ensureLayout<T extends { html: string; subject: string }>(
    params: T,
    tenantScoped: boolean,
  ): Promise<T> {
    if (isLayoutHtml(params.html)) return params;
    const isDocument = /<!doctype|<html[\s>]|<body[\s>]/i.test(params.html);
    this.logger.error(
      `Email "${params.subject.slice(0, 60)}" reached the send path outside the shared layout${isDocument ? "" : " — wrapped it"}. Build it with email-layout.ts.`,
    );
    if (isDocument) return params;
    const look: EmailLook = tenantScoped ? await this.tenantLook() : { kind: "neutral" };
    const footerNote =
      look.kind === "tenant"
        ? endSentence(`Sent by ${look.name}`)
        : "This is an automated message.";
    return {
      ...params,
      html: wrapUnbrandedHtml({ look, subject: params.subject, html: params.html, footerNote }),
    };
  }

  // ─── Transactional From-identity (Resend) ──────────────────────────────────

  /** Extract the bare address from a `Name <addr@x>` (or plain `addr@x`) header. */
  private addressOf(fromHeader: string): string {
    const m = fromHeader.match(/<([^>]+)>/);
    return (m ? m[1] : fromHeader).trim();
  }

  /**
   * A verified per-tenant OWN-domain from-address, or null. Reads the sending-domain
   * config that the domain-verification flow persists once Resend reports the domain
   * `verified` and the operator picked a from-address (SystemConfig `email.sendingDomain`).
   * Null until a tenant sets up + verifies their own domain — the platform address is
   * used in that case.
   */
  private async getVerifiedOwnDomainFrom(): Promise<string | null> {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) return null;
    const row = await this.prisma
      .forTenant()
      .systemConfig.findFirst({ where: { key: "email.sendingDomain" } });
    if (!row?.value) return null;
    try {
      const cfg = JSON.parse(row.value) as { status?: string; fromAddress?: string };
      if (cfg.status === "verified" && cfg.fromAddress) return cfg.fromAddress;
    } catch {
      /* corrupt config → fall back to the platform address */
    }
    return null;
  }

  /**
   * The From header for a tenant's transactional email via Resend:
   * `"<Business Name>" <verified sending address>`. Uses the tenant's own verified
   * domain address when set up, else the platform verified address (EMAIL_FROM). The
   * address MUST be on a domain verified in Resend or the send is rejected — that's
   * why we never send from a raw tenant mailbox here (deliverability), only set the
   * display name + Reply-To to identify the business.
   */
  private async getResendFrom(): Promise<string> {
    const businessName = this.sanitizeDisplayName(await this.getTenantBusinessName());
    const address = (await this.getVerifiedOwnDomainFrom()) ?? this.addressOf(this.platformFrom);
    return businessName ? `${businessName} <${address}>` : address;
  }

  /**
   * Reply-To for tenant email — the business's own email, so a customer replying to an
   * invoice reaches the tenant, not the platform sending domain. Uses the customer-
   * facing email, falling back to the tenant's configured From email, then the tenant
   * admin's own login email; undefined only when none of those exist (replies then go
   * to the sending address).
   */
  private async getReplyTo(): Promise<string | undefined> {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) return undefined;
    const cfg = await this.prisma.tenantConfig.findFirst({ where: { tenantId } });
    const configured = cfg?.customerEmail?.trim() || cfg?.smtpFromEmail?.trim();
    if (configured) return configured;
    const admin = await this.prisma.user.findFirst({
      where: { tenantId, role: "TENANT_ADMIN", deletedAt: null, status: "ACTIVE" },
      // Deterministic pick among multiple ACTIVE admins — the longest-tenured
      // one, not whatever order the DB happens to return.
      orderBy: { createdAt: "asc" },
      select: { email: true },
    });
    return admin?.email?.trim() || undefined;
  }

  // ─── Per-tenant sending-domain verification (Resend domains API, Phase 2) ────
  // Lets a tenant send from THEIR OWN domain (any address on it) with proper SPF/DKIM
  // instead of a shared platform address. Config is stored (non-secret — the DNS
  // records + from-address are public) under SystemConfig `email.sendingDomain`:
  //   { domain, resendId, status, records[], fromAddress }

  private static readonly SENDING_DOMAIN_KEY = "email.sendingDomain";

  /** Normalize Resend's domain status to our small enum. */
  private mapDomainStatus(s: unknown): "pending" | "verified" | "failed" {
    const v = (typeof s === "string" ? s : "").toLowerCase();
    if (v === "verified") return "verified";
    if (v.includes("fail")) return "failed";
    return "pending";
  }

  /** Normalize Resend's records array to a stable DNS-record shape for the UI. */
  private mapDomainRecords(records: any): Array<{
    record: string;
    type: string;
    name: string;
    value: string;
    priority?: number;
    status?: string;
  }> {
    if (!Array.isArray(records)) return [];
    return records.map((r: any) => ({
      record: r.record ?? r.type ?? "",
      type: r.type ?? "",
      name: r.name ?? "",
      value: r.value ?? "",
      ...(r.priority != null ? { priority: Number(r.priority) } : {}),
      ...(r.status ? { status: String(r.status) } : {}),
    }));
  }

  private async readSendingDomainConfig(): Promise<{
    domain: string;
    resendId: string;
    status: "pending" | "verified" | "failed";
    records: any[];
    fromAddress: string | null;
  } | null> {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) return null;
    const row = await this.prisma
      .forTenant()
      .systemConfig.findFirst({ where: { key: EmailService.SENDING_DOMAIN_KEY } });
    if (!row?.value) return null;
    try {
      const cfg = JSON.parse(row.value);
      return cfg && cfg.domain ? cfg : null;
    } catch {
      return null;
    }
  }

  private async writeSendingDomainConfig(cfg: object | null): Promise<void> {
    // SA-1105 Q6: the one config-write home. `forTenant()` is the UNSCOPED client with no business in context, so the
    // find-then-update that stood here could rewrite another business's row; `set` refuses without a business.
    await this.systemConfig.set(EmailService.SENDING_DOMAIN_KEY, JSON.stringify(cfg), "customer");
  }

  /** Current sending-domain state for the settings UI. */
  async getSendingDomainStatus(): Promise<{
    platformConfigured: boolean;
    domain: string | null;
    status: "none" | "pending" | "verified" | "failed";
    records: any[];
    fromAddress: string | null;
  }> {
    const cfg = await this.readSendingDomainConfig();
    return {
      // Either platform transport counts as "platform email is set up" — own-domain
      // sending itself remains Resend-only (enforced in addSendingDomain below).
      platformConfigured: !!(this.resend || this.platformSmtp),
      domain: cfg?.domain ?? null,
      status: cfg?.status ?? "none",
      records: cfg?.records ?? [],
      fromAddress: cfg?.fromAddress ?? null,
    };
  }

  /**
   * Register the tenant's sending domain with Resend and store the DNS records to add.
   * Own-domain sending is a Resend-only feature — platform SMTP is a single
   * authenticated Google Workspace mailbox and can never send as another domain, so
   * that case gets its own explanation rather than the generic "not set up" message.
   */
  async addSendingDomain(domain: string) {
    if (!this.resend) {
      if (this.platformSmtp) {
        throw new BadRequestException(
          "Own-domain sending is a Resend-only feature — platform email is currently routed " +
            "through Google Workspace SMTP, a single authenticated mailbox that can't send as " +
            "another domain. Set RESEND_API_KEY (and unset SMTP_HOST) to use your own domain.",
        );
      }
      throw new BadRequestException(
        "Platform email isn't set up yet. An admin must set RESEND_API_KEY before verifying a domain.",
      );
    }
    const name = (domain ?? "")
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .replace(/\/.*$/, "");
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(name)) {
      throw new BadRequestException("Enter a valid domain, e.g. mail.yourbusiness.com");
    }
    const res: any = await this.resend.domains.create({ name });
    if (res?.error) {
      throw new BadRequestException(res.error?.message ?? "Resend couldn't add this domain.");
    }
    const d = res?.data ?? {};
    await this.writeSendingDomainConfig({
      domain: name,
      resendId: d.id ?? "",
      status: this.mapDomainStatus(d.status),
      records: this.mapDomainRecords(d.records),
      fromAddress: null,
    });
    return this.getSendingDomainStatus();
  }

  /** Re-fetch the domain's status + records from Resend (poll after adding DNS). */
  async refreshSendingDomain() {
    const cfg = await this.readSendingDomainConfig();
    if (!cfg?.resendId || !this.resend) return this.getSendingDomainStatus();
    const res: any = await this.resend.domains.get(cfg.resendId);
    const d = res?.data;
    if (d) {
      cfg.status = this.mapDomainStatus(d.status);
      const recs = this.mapDomainRecords(d.records);
      if (recs.length) cfg.records = recs;
      await this.writeSendingDomainConfig(cfg);
    }
    return this.getSendingDomainStatus();
  }

  /** Ask Resend to verify the domain (checks DNS), then refresh the stored status. */
  async verifySendingDomain() {
    const cfg = await this.readSendingDomainConfig();
    if (!cfg?.resendId || !this.resend) {
      throw new BadRequestException("Add a sending domain first.");
    }
    const res: any = await this.resend.domains.verify(cfg.resendId);
    if (res?.error) {
      throw new BadRequestException(res.error?.message ?? "Verification couldn't be started.");
    }
    return this.refreshSendingDomain();
  }

  /** Choose the from-address on the verified domain (any address on it). */
  async setSendingFromAddress(address: string) {
    const cfg = await this.readSendingDomainConfig();
    if (!cfg || cfg.status !== "verified") {
      throw new BadRequestException("Verify your domain before choosing a From address.");
    }
    const addr = (address ?? "").trim().toLowerCase();
    if (!addr.includes("@") || !addr.endsWith(`@${cfg.domain}`)) {
      throw new BadRequestException(
        `The From address must be on ${cfg.domain} — e.g. invoices@${cfg.domain}`,
      );
    }
    cfg.fromAddress = addr;
    await this.writeSendingDomainConfig(cfg);
    return this.getSendingDomainStatus();
  }

  /** Remove the tenant's sending domain (reverts to the platform address). */
  async removeSendingDomain() {
    const cfg = await this.readSendingDomainConfig();
    if (cfg?.resendId && this.resend) {
      try {
        await this.resend.domains.remove(cfg.resendId);
      } catch {
        /* already gone / transient — clear locally regardless */
      }
    }
    await this.writeSendingDomainConfig(null);
    return this.getSendingDomainStatus();
  }

  // ─── Verify SMTP connection (pre-save) ─────────────────────────────────────

  /**
   * Do a REAL SMTP handshake + login with the given (possibly unsaved) settings and
   * report the result in plain language — so a tenant knows their credentials work
   * BEFORE saving, instead of discovering a typo on the first invoice send. When
   * `password` is blank, falls back to the tenant's saved password (lets them re-test
   * after saving without retyping). Never throws for a connection problem; the SSRF
   * guard's rejection is also returned as a friendly failure.
   */
  async verifySmtpConnection(candidate: {
    host?: string;
    port?: number;
    secure?: boolean;
    user?: string;
    password?: string;
  }): Promise<{ ok: boolean; message: string }> {
    const host = candidate.host?.trim() ?? "";
    const user = candidate.user?.trim() ?? "";
    const port = Number(candidate.port ?? 587);
    let pass = candidate.password ?? "";
    if (!pass) {
      const saved = await this.getTenantEmailConfig();
      // Only reuse the saved password when it belongs to the same mailbox+server —
      // a saved Gmail password must not be replayed against a newly-typed host.
      if (saved && saved.host === host && saved.user === user) pass = saved.pass;
    }
    if (!host || !user || !pass) {
      return {
        ok: false,
        message: "Enter the SMTP host, email address, and password first, then test again.",
      };
    }

    try {
      assertSafeSmtpEndpoint(host, port);
    } catch (err: any) {
      return { ok: false, message: err?.message ?? "SMTP host is not permitted" };
    }

    try {
      const secure = !!candidate.secure;
      const transport = nodemailer.createTransport({
        host,
        port,
        secure,
        // A 587 server that won't offer STARTTLS would otherwise hand the tenant's
        // password over in cleartext — refuse instead of silently degrading. Every
        // mainstream host (Gmail, M365) offers STARTTLS on 587; 465 already implies
        // TLS-from-connect (secure:true) so this only applies to the STARTTLS pairing.
        requireTLS: port === 587 && !secure,
        auth: { user, pass },
        // Fail fast — the settings UI is waiting on this round-trip.
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 15_000,
      });
      await transport.verify();
      return { ok: true, message: "Connection successful — your credentials were accepted." };
    } catch (err: any) {
      this.logger.warn(`SMTP verify failed for ${host}:${port} — ${err?.message}`);
      return { ok: false, message: mapSmtpError(err, host, port, user) };
    }
  }

  // ─── Send test email ───────────────────────────────────────────────────────

  async sendTestEmail(toEmail: string): Promise<{ success: boolean; message: string }> {
    const businessName = await this.getTenantBusinessName();
    const line = `This is a test email from ${businessName}. Your SMTP configuration is working correctly.`;
    const { html, text } = renderEmailLayout({
      look: { kind: "tenant", name: businessName },
      heading: "Test email",
      bodyHtml: emailParagraph(escapeHtml(line)),
      bodyText: [line],
      footerNote:
        "You are getting this because someone on your team sent a test from email settings.",
    });
    // send() is honest-by-result and never throws for a delivery/config problem.
    const result = await this.send({
      tenantId: this.prisma.getTenantId() ?? null,
      to: toEmail,
      subject: `${businessName} — Test Email`,
      html,
      text,
    });

    if (result.delivered) {
      // Resend rescued a failing tenant SMTP attempt: the test mail DID arrive (say so
      // honestly), but stay quiet about nothing else — the tenant's own SMTP is still
      // broken and this is the one place they'll find out, so append the mapped reason.
      if (result.smtpFallbackReason) {
        return {
          success: true,
          message: `Test email delivered via ${BRAND.name}'s mail service — but your own SMTP failed: ${result.smtpFallbackReason}`,
        };
      }
      return { success: true, message: "Test email sent successfully" };
    }

    // Not delivered. Prefer the mapped SMTP diagnostic — the same one /email/verify
    // shows — over a generic message whenever the SMTP attempt actually produced one.
    if (result.smtpFallbackReason) {
      return { success: false, message: result.smtpFallbackReason };
    }
    return {
      success: false,
      message:
        result.transport === "none"
          ? "Email isn't set up yet. Add your SMTP settings below (or ask an admin to configure a platform email key), then test again."
          : "Failed to send test email. Check your SMTP host, port, username, and password.",
    };
  }

  // ─── Send Invoice ──────────────────────────────────────────────────────────

  async sendInvoice(params: {
    to: string;
    customerName: string;
    invoiceNumber: string;
    invoiceId: string;
    issueDate: string;
    dueDate: string;
    /**
     * Structured "Net 30"-style label, persisted alongside the due date so the
     * two can never disagree. Undefined/null on historical invoices predating
     * this field — renders nothing beside the due date.
     */
    paymentTermsLabel?: string | null;
    total: number;
    /**
     * CONFIRMED (PAID)-basis amount already collected (F03/R8) — mirrors the
     * PDF's Amount Paid. Undefined on a caller that hasn't been updated yet;
     * the tfoot then falls back to a single "Amount Due" = `total` row (the
     * pre-F03 rendering) instead of a misleading $0-paid line.
     * B421: cash-only — a CREDIT_NOTE or ADVANCE application must never
     * render here, which is exactly the client's original complaint reaching
     * an email sent to their own customer.
     */
    totalPaid?: number;
    /** Confirmed CREDIT_NOTE applications (B421) — reduces balanceDue but is
     *  never cash the customer paid; rendered as its own neutral line. */
    creditApplied?: number;
    /** Confirmed ADVANCE applications (B421) — same treatment. */
    advanceApplied?: number;
    /** Credit note numbers backing `creditApplied` (B421) — "Credit issued —
     *  CN-…". Empty/absent renders the line without a number. */
    creditNoteNumbers?: string[];
    /**
     * CONFIRMED-basis outstanding balance (F03/R8) — what a reminder must
     * demand. NEVER pass `total` here: dunning a customer for the full amount
     * after they've already paid part of it is exactly the bug this exists to
     * kill (B102).
     */
    balanceDue?: number;
    items: {
      description: string;
      qty: number;
      unitPrice: number;
      subtotal: number;
      /** Suggested retail price snapshot, per PIECE — display-only, null renders nothing. */
      msrp?: number | null;
      /**
       * Pre-promo/pre-adjustment per-unit price, for the strikethrough (F03/R9)
       * — null/undefined renders no strike. Mirrors the web invoice detail
       * renderer and the PDF's `showOriginalPrice` (a MANUAL upsell — unitPrice
       * ABOVE originalPrice — never shows it).
       */
      originalPrice?: number | null;
      priceType?: string | null;
      /** BUY_N_GET_M free units on this line — null/0 renders no note. */
      promoFreeUnits?: number | null;
      /** SA-1029: per-piece price beside a pack line (display only) — null/undefined renders nothing. */
      perBaseUnit?: PerBaseUnitPrice | null;
      /** units_v1/boxed split (B653) — null/null renders the bare `qty`, unchanged. */
      boxes?: number | null;
      pieces?: number | null;
      /** units_v1 sold-unit noun ("Case") — null/undefined defaults to "box"/"boxes". */
      unitLabel?: string | null;
      /** W-1185: what the "Items" count reads; the sale-time words and the system marker (NSF fee). */
      unitsPerBox?: number | null;
      packLabel?: string | null;
      baseLabel?: string | null;
      /** W-1185: the line's selling unit (live product.unit): a plain line counts in it. */
      unit?: string | null;
      systemKind?: string | null;
      /** W-1485: the line's frozen category label (sections of a grouped invoice). */
      productCategoryLabel?: string | null;
    }[];
    /** W-1485: "category" prints a heading per category; the stored subtotal gates the section totals. */
    sectionGrouping?: string | null;
    storedSubtotal?: number | null;
    /** W-1485: the tenant's hide-section-subtotals preference, as on the PDF (headings stay). */
    hideSectionSubtotals?: boolean;
    /** W-1367 PR-3: the tenant's showCategorySummary (off by default): prints the Summary by category block. */
    showCategorySummary?: boolean;
    pdfUrl?: string;
    isReminder?: boolean;
    /**
     * The tenant's `invoice.hideOriginalPrice` setting (F03/R9), passed in by the
     * caller exactly as the PDF payload carries it. True suppresses EVERY
     * strikethrough: the attached PDF and the web detail page already honour it,
     * so without it this body would be the one place a tenant's hidden pre-promo
     * price leaks to the buyer.
     */
    hideOriginalPrice?: boolean;
    /** The tenant's `invoice.hidePerPiece` setting (owner ruling 2026-11-04): true leaves the Per piece column and figure out of the body. */
    hidePerPiece?: boolean;
    /** R6a: the tenant's `invoice.hideAmountPaid` / `invoice.hideBalanceDue`: true leaves that line out of the invoice email (a reminder ignores both). */
    hideAmountPaid?: boolean;
    hideBalanceDue?: boolean;
    /** SA-1197: the server's account rows (accountBlockRows), printed as given under Balance Due; a reminder prints none. */
    accountRows?: InvoiceAccountRow[];
    /** W-3270: tax, other charges, discount (negative) and shipping as stored; only the non-zero ones. */
    chargeRows?: { label: string; amount: number }[];
    /**
     * Row 401: a counter sale paid at the till is settled when it is rung, so the body prints no Due Date and no
     * Terms (the caller decides with `isPaidAtSale`, the rule the invoice page follows). Absent/false = both show.
     */
    hideTerms?: boolean;
    /** W-1486: the tenant's `invoice.footerText`, plain text closing the invoice email (escaped); absent or blank = nothing. */
    footerText?: string;
    /** W-1486: the tenant's `invoice.hideDueTerms`: true leaves the Due Date and Terms rows out of the invoice email (never the deposit schedule, never a reminder). */
    hideDueTerms?: boolean;
    /** Deposit schedule (display-only, derived server-side) — null/absent renders nothing. */
    depositAmount?: number | null;
    depositDueDate?: string | null;
    /**
     * The invoice PDF, attached alongside the existing Download-PDF link (never instead
     * of it — some inboxes strip attachments). `undefined` when the caller couldn't
     * generate/read the PDF or it exceeded `MAX_INVOICE_EMAIL_ATTACHMENT_BYTES`
     * (`invoices.service.ts#buildInvoiceEmailAttachment`) — the email still sends,
     * link-only, exactly as before this field existed.
     */
    attachment?: { filename: string; content: Buffer; contentType: string };
    /**
     * I-120 (SA-861 rule 8): the ONE email of "Complete at counter": the order-complete subject and intro over the
     * same invoice body (lines, paid now, balance). Absent = today's invoice email, unchanged.
     */
    completion?: { orderNumber: string };
    /**
     * B1372 (SA-1177 K2): the numbers of the invoices in this email that were emailed before and changed since. Each gets
     * one line under the intro: "Invoice {n} changed since we last sent it. This is the updated copy." Absent/empty = none.
     */
    changedSinceSent?: string[];
    /** I-120: the order's other invoices' PDFs, one attachment each, beside `attachment`. */
    extraAttachments?: { filename: string; content: Buffer; contentType: string }[];
    /** W-1286 (SA-1202 C6): the other invoices this email is about (a completion email); each gets its own delivery row. */
    alsoInvoiceIds?: string[];
    /**
     * W-1443 (SA-1516): this is the PRIVATE copy to the staff member who sent the invoice (`to` = that member), not the
     * customer's email: `sentTo` is the customer address it went to. Same body and attachments as the customer got.
     */
    staffCopy?: { sentTo: string };
    /**
     * IF-8b (PR 27): the business CC list, on the customer's INVOICE email only. Handed to `send` as is; the transport
     * screens each address (IF-8a). Never set on a reminder or the private copy.
     */
    cc?: string[];
  }) {
    const businessName = await this.getTenantBusinessName();
    const baseSubject = params.completion
      ? `Your order ${params.completion.orderNumber} is complete — invoice attached`
      : params.isReminder
        ? `Payment Reminder — Invoice ${params.invoiceNumber}`
        : `Invoice ${params.invoiceNumber}`;
    const copyOf = params.staffCopy?.sentTo;
    const subject = copyOf
      ? headerSafeSubject(`Copy: ${baseSubject} (sent to ${copyOf})`)
      : baseSubject;

    const { html, text } = this.buildInvoiceEmail(
      copyOf ? { ...params, staffCopyNote: `You sent this invoice to ${copyOf}.` } : params,
      businessName,
      await this.tenantLook(),
    );
    // W-1286 (SA-1202 C6): the invoice email records its own delivery row (one per invoice it names), so a later bounce
    // finds it. No tenant in scope (a system caller) = nothing recorded, as before.
    const tenantId = this.prisma.getTenantId();
    return this.send({
      tenantId: tenantId ?? null,
      to: params.to,
      ...(params.cc?.length && !copyOf && !params.isReminder ? { cc: params.cc } : {}),
      subject,
      html,
      text,
      attachments:
        params.attachment || params.extraAttachments?.length
          ? [...(params.attachment ? [params.attachment] : []), ...(params.extraAttachments ?? [])]
          : undefined,
      ...(tenantId
        ? {
            delivery: {
              tenantId,
              kind: copyOf
                ? ("INVOICE_STAFF_COPY" as const)
                : params.isReminder
                  ? ("INVOICE_REMINDER" as const)
                  : ("INVOICE_SENT" as const),
              entityType: "Invoice",
              entityId: params.invoiceId,
              ...(params.alsoInvoiceIds?.length ? { alsoEntityIds: params.alsoInvoiceIds } : {}),
            },
          }
        : {}),
    });
  }

  // ─── Internal send ─────────────────────────────────────────────────────────

  /** B911: the log form of a recipient — the domain only, never the full address. */
  private logRecipient(to: string): string {
    return logRecipient(to);
  }

  /**
   * #2854 Opus B4+r2: ONE refusal shared by BOTH public send paths — `send()` and
   * `sendPlatform()` (which is called directly by set-password / tenant-welcome /
   * email-change / role-change, billing-notification and onboarding, so a guard in
   * `send()` alone left an admin resetPassword mailing an @imported.local user).
   * Import sentinels (@imported.local / @placeholder.local) are non-routable;
   * refusing is treated exactly like "no email on file". Honest result (R5).
   * The warn log carries the sentinel DOMAIN only, never the full address.
   */
  private refuseSentinel(
    to: string,
  ): { delivered: false; transport: "none"; error: string } | null {
    if (!isInternalEmail(to)) return null;
    this.logger.warn(
      `send refused: recipient is at the internal sentinel domain ${this.logRecipient(to)} (no real email on file)`,
    );
    return {
      delivered: false,
      transport: "none",
      error: "Recipient is an internal placeholder address (no real email on file).",
    };
  }

  /**
   * W-1464 (SA-1538 PR-A): the mail wall, beside `refuseSentinel` at both public send entries. A TEST-class
   * business may mail only the addresses on its list (PlatformConfig). A platform-class caller that names no
   * business (null) is never held; any other send falls back to the request's business; a send with no business
   * field at all is held under its own code. A list that cannot be read holds (fail closed); a class that cannot be read holds too
   * and logs an error. A TEST business with no list is the dark step: sends, logs once.
   * Logs carry the recipient domain only (B911).
   */
  private async holdForTestBusiness(
    tenantId: string | null | undefined,
    to: string,
  ): Promise<{
    delivered: false;
    transport: "none";
    error: string;
    holdCode: typeof MAIL_WALL_HOLD_CODE | typeof MAIL_WALL_UNCHECKED_CODE;
  } | null> {
    if (tenantId === undefined) {
      // A path that should name its business and does not is a programming error: fail closed, loudly.
      this.logger.error(
        "mail wall: a send reached the wall with no business field; the send is held",
      );
      return {
        delivered: false,
        transport: "none",
        error: "Not sent: the business could not be checked against its allowed list.",
        holdCode: MAIL_WALL_UNCHECKED_CODE,
      };
    }
    if (!tenantId) return null;
    let klass: string | undefined;
    try {
      klass = (
        await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { class: true } })
      )?.class;
    } catch {
      // Fail closed: a business whose class cannot be read is held, never let through.
      this.logger.error("mail wall: the business class could not be read; the send is held");
      return {
        delivered: false,
        transport: "none",
        error: "Not sent: the business could not be checked against its allowed list.",
        holdCode: MAIL_WALL_HOLD_CODE,
      };
    }
    if (klass !== "TEST") return null;
    let list: Awaited<ReturnType<typeof readMailWall>>;
    try {
      list = await readMailWall(this.prisma, tenantId);
    } catch {
      list = { kind: "unreadable" };
    }
    const decision = decideRecipientWall({ klass, list, to });
    if (decision === "would-hold") {
      this.logger.warn(
        `mail wall (dark): ${MAIL_WALL_WOULD_HOLD} a send to ${this.logRecipient(to)}: this test business has no allowed list yet`,
      );
      return null;
    }
    if (decision === "allow") return null;
    this.logger.warn(
      `mail wall: held a send to ${this.logRecipient(to)}: not on this test business's allowed list`,
    );
    return {
      delivered: false,
      transport: "none",
      error: "Not sent: this is a test business and the recipient is not on its allowed list.",
      holdCode: MAIL_WALL_HOLD_CODE,
    };
  }

  /**
   * Send an email and return an HONEST result. NEVER throws for a delivery/config
   * problem — it returns `{delivered:false, …}` instead — so fire-and-forget callers
   * (auth password-reset, account-merge) are never turned into a 500 by an
   * unconfigured or failing mail server, while callers that must confirm delivery
   * (invoice send, the settings Test button) check `delivered` and surface the truth.
   * Previously this returned success for THREE non-delivering cases (unconfigured →
   * mock, tenant-SMTP failure → fallthrough → mock, and Resend API-level rejection
   * whose `result.error` was never inspected), which is why the UI said "sent" when
   * nothing went out.
   *
   * WS4: pass `delivery` to record exactly one `EmailDelivery` row (SENT/FAILED) for the attempt.
   * The row write is best-effort and never changes the result; without `delivery` nothing is
   * recorded (every existing caller is unchanged).
   */
  async send(
    params: EmailSendParams & {
      delivery?: EmailDeliveryContext;
      /**
       * W-1464: the business this mail is on behalf of, named by the caller (never read off the request,
       * which a cron or a public route does not have). `null` only where no business exists at all.
       */
      tenantId: string | null;
    },
  ): Promise<EmailSendResult> {
    // B460: the one place a tenant-supplied subject becomes a header line (sendPlatform has its own).
    params = { ...params, subject: headerSafeSubject(params.subject) };
    // Sentinel guard (#2854 Opus B4 + r2): the public `send` is the one entry; a sentinel refuses
    // BEFORE any transport or delegation. With a delivery ctx the refusal records ONE masked
    // FAILED row (SA-615(3)); without a ctx nothing is recorded.
    // A platform-class send names its business or none; any other send falls back to the request's.
    const wallTenant =
      params.senderClass === "platform"
        ? params.tenantId
        : params.tenantId === undefined
          ? undefined
          : (params.tenantId ?? this.prisma.getTenantId());
    const refusedTo =
      this.refuseSentinel(params.to) ?? (await this.holdForTestBusiness(wallTenant, params.to));
    if (refusedTo) {
      const ctx = params.delivery;
      if (ctx) {
        try {
          await this.deliveries.record({
            tenantId: ctx.tenantId,
            kind: ctx.kind,
            toAddress: `***${this.logRecipient(params.to)}`,
            entityType: ctx.entityType,
            entityId: ctx.entityId,
            status: "FAILED",
            providerMessageId: null,
            error: refusedTo.error,
            attempts: 0,
            sentAt: null,
          });
        } catch {
          // audit failure must never change the refusal result
        }
      }
      return refusedTo;
    }

    const { delivery, cc, ...rest } = params;
    // IF-8a: every CC address gets the checks To got, before any transport; a refused one never blocks the customer.
    const ccScreen = await this.screenCcForSend(cc, params.to, params.senderClass, wallTenant);
    const ledger = newCcLedger(ccScreen.kept);
    if (!delivery) {
      const plain = await this.sendWithCc(rest, ledger);
      return withCcDelivered(plain.result, cc, plain.ccSent);
    }

    // W-1286 (SA-1202 C4'): a recorded send carries one random reference header, stored with its row.
    const refToken = newDeliveryRefToken();
    let out: CcSendOutcome;
    try {
      out = await this.sendWithCc(rest, ledger, refToken);
    } catch (err) {
      settleCcRest(ledger, "unsent");
      out = {
        result: {
          delivered: false,
          transport: "none",
          error: redactAddresses((err as Error)?.message ?? "Email send failed"),
        },
        attempts: ledger.retried ? 2 : 1,
        ccSent: ledger.sent,
        ccFailed: ledger.failed,
      };
    }
    const { result } = out;
    try {
      await this.deliveries.record({
        tenantId: delivery.tenantId,
        kind: delivery.kind,
        toAddress: params.to,
        entityType: delivery.entityType,
        entityId: delivery.entityId,
        status: result.delivered ? "SENT" : "FAILED",
        providerMessageId: result.delivered ? (result.id ?? null) : null,
        error: result.delivered
          ? null
          : sanitizeDeliveryError(
              result.error ?? result.smtpFallbackReason ?? "Email was not delivered",
            ),
        attempts: out.attempts,
        sentAt: result.delivered ? new Date() : null,
        alsoEntityIds: delivery.alsoEntityIds,
        route: result.route ?? "none",
        refToken,
        fallbackReason: result.fallbackReason ?? null,
      });
      await this.recordCcRows(delivery, result, out.ccSent, [...ccScreen.refused, ...out.ccFailed]);
    } catch {
      // audit failure must never change the send result
    }
    return withCcDelivered(result, cc, out.ccSent);
  }

  /** IF-8a: the To checks, run for each CC address of a send (the pure ones in email-cc.ts, then the wall). */
  private async screenCcForSend(
    cc: string[] | undefined,
    to: string,
    senderClass: EmailSendParams["senderClass"],
    wallTenant: string | null | undefined,
  ): Promise<CcScreen> {
    if (!cc?.length) return { kept: [], refused: [] };
    const first: CcScreen =
      senderClass === "platform"
        ? {
            kept: [],
            refused: cc.map((address) => ({ address: String(address), reason: "platform" })),
          }
        : screenCc(cc, to);
    const kept: string[] = [];
    const refused = [...first.refused];
    for (const address of first.kept) {
      if (await this.holdForTestBusiness(wallTenant, address))
        refused.push({ address, reason: "held" });
      else kept.push(address);
    }
    for (const r of refused) {
      // B911: the domain only, and nothing at all of a value that is not one plain address.
      const where = ccRowAddress(r) === "***" ? "" : ` ${this.logRecipient(r.address)}`;
      this.logger.warn(`cc dropped before sending (${r.reason}):${where || " not an address"}`);
    }
    return { kept, refused };
  }

  /**
   * IF-8a: the transport chain with the checked CC list (the ledger). The customer's outcome is the result
   * (`delivered` means the customer). Each route settles the CC addresses on the message it took (R-1481 m1); a CC
   * still owed when the chain ends was on no message a server took.
   */
  private async sendWithCc(
    params: EmailSendParams,
    ledger: CcLedger,
    refToken?: string,
  ): Promise<CcSendOutcome> {
    const result = await this.sendUnrecorded(params, refToken, ledger);
    settleCcRest(ledger, "unsent");
    return {
      result,
      attempts: ledger.retried ? 2 : 1,
      ccSent: ledger.sent,
      ccFailed: ledger.failed,
    };
  }

  /**
   * IF-8a: one SMTP send carrying the CC addresses still owed. A message the server took settles every CC on it; a
   * refused customer then throws, so the chain goes on for the customer alone, without CC (R-1481 m1). Only a definite
   * recipient refusal is retried, once, on this server without CC (R-1481 m2); any other failure throws as before.
   */
  private async smtpSendWithCc(
    transport: ReturnType<typeof nodemailer.createTransport>,
    mail: nodemailer.SendMailOptions & { to: string },
    ledger: CcLedger | undefined,
    route: EmailRoute,
  ): Promise<{ messageId?: string }> {
    if (!ledger?.left.length) return transport.sendMail(mail);
    let info: unknown;
    try {
      info = await transport.sendMail({ ...mail, cc: ledger.left });
    } catch (err) {
      if (!isRecipientRefusal(err)) throw err;
      settleCcRest(ledger, "retried-without-cc");
      ledger.retried = true;
      return transport.sendMail(mail);
    }
    if (settleCcAccepted(ledger, info, mail.to, route)) {
      throw Object.assign(new Error("The mail server refused the recipient address"), {
        code: "EENVELOPE",
      });
    }
    return info as { messageId?: string };
  }

  /** IF-8a: one INVOICE_CC row per CC address, the customer's sibling: no token, the same provider message id when sent. */
  private async recordCcRows(
    delivery: EmailDeliveryContext,
    result: EmailSendResult,
    sent: CcSent[],
    failed: CcOutcome[],
  ): Promise<void> {
    const common = {
      tenantId: delivery.tenantId,
      kind: "INVOICE_CC" as const,
      entityType: delivery.entityType,
      entityId: delivery.entityId,
      alsoEntityIds: delivery.alsoEntityIds,
      refToken: null,
    };
    for (const s of sent) {
      await this.deliveries.record({
        ...common,
        toAddress: s.address,
        status: "SENT",
        providerMessageId: s.id ?? null,
        error: null,
        attempts: 1,
        sentAt: new Date(),
        route: s.route,
        fallbackReason: s.route === result.route ? (result.fallbackReason ?? null) : null,
      });
    }
    for (const o of failed) {
      const reachedServer = ccReachedTransport(o.reason);
      await this.deliveries.record({
        ...common,
        toAddress: ccRowAddress(o),
        status: "FAILED",
        providerMessageId: null,
        error: CC_REFUSAL_TEXT[o.reason],
        attempts: reachedServer ? 1 : 0,
        sentAt: null,
        route: reachedServer ? (result.route ?? "none") : null,
      });
    }
  }

  /** The transport chain itself (mailbox, tenant SMTP, platform SMTP, Resend), no audit row. PRIVATE: every caller goes through `send`, the one entry a recipient guard can sit on. */
  private async sendUnrecorded(
    params: EmailSendParams,
    /** W-1286 (SA-1202 C4'): set only on a recorded send; the same value goes into every transport's header. */
    refToken?: string,
    /** IF-8a: the CC addresses still owed; each route that takes the message settles them. */
    ledger?: CcLedger,
  ): Promise<EmailSendResult> {
    const refHeaders = refToken ? { headers: { [DELIVERY_REF_HEADER]: refToken } } : {};
    // Security review Phase 2: a platform-class send is a full DELEGATION to `sendPlatform()`
    // — not a set of skipped branches inside this method. `sendPlatform` never resolves
    // tenant SMTP, a tenant's own Reply-To, or a tenant's connected mailbox; it always uses
    // the bare platform From. This also means it never reads `prisma.getTenantId()`, so an
    // in-request platform send (e.g. an admin's own action triggering a security notice)
    // cannot accidentally pick up THEIR tenant's own anything.
    if (params.senderClass === "platform") {
      // `sendPlatform` has no `layout` or attachments: they would vanish without a sound (a
      // tenant fragment would go out in the neutral wrap, a PDF would not go at all). Say so.
      if (params.layout || params.attachments?.length) {
        this.logger.error(
          `Email "${params.subject.slice(0, 60)}" asked for a platform send with ${params.layout ? "a layout spec" : "attachments"}, which the platform path drops. Build a platform email with email-layout.ts, or send tenant mail without senderClass "platform".`,
        );
      }
      // The wall already ran at the send entry (same business), so it does not run a second time here.
      return this.deliverPlatform(
        {
          to: params.to,
          subject: params.subject,
          html: params.html,
          text: params.text,
          replyTo: params.replyTo,
        },
        refToken,
      );
    }

    params = await this.composeLayout(params);
    params = await this.ensureLayout(params, true);

    // Reply-To = the business's own email so customer replies reach the tenant, not the
    // (platform) sending address. Applies to every transport, including the mailbox.
    const replyTo = params.replyTo ?? (await this.getReplyTo());

    // 0. Leading branch (PR-3, no parallel path — every other branch is unchanged): a
    // CONNECTED (or THROTTLED-but-past-its-window) tenant Google mailbox sends first.
    // `MailboxSendService.trySend` never throws and returns delivered:false for "not
    // applicable" (no connection, REVOKED, still THROTTLED, a refresh failure, or a Gmail API
    // error) — every one of those falls through to the existing tenant-SMTP → platform-SMTP →
    // Resend chain below, unchanged.
    const tenantId = this.prisma.getTenantId();
    if (tenantId) {
      const businessName = this.sanitizeDisplayName(await this.getTenantBusinessName());
      const mailboxResult = await this.mailboxSend.trySend(tenantId, {
        to: params.to,
        subject: params.subject,
        html: params.html,
        text: params.text,
        replyTo,
        fromName: businessName || undefined,
        attachments: params.attachments,
        ...refHeaders,
        ...(ledger?.left.length ? { cc: ledger.left } : {}),
      });
      if (mailboxResult.delivered) {
        if (ledger) settleCcSent(ledger, mailboxResult.id, "mailbox");
        return {
          delivered: true,
          transport: "mailbox",
          route: "mailbox",
          id: mailboxResult.id,
          fromAddress: mailboxResult.fromAddress,
        };
      }
    }

    // 1. Try per-tenant SMTP if configured. A config/SSRF error or send failure is
    // caught (not thrown) so we can fall back to Resend and stay honest-by-result.
    const emailCfg = await this.getTenantEmailConfig();
    let smtpError: string | undefined;
    let smtpFallbackReason: string | undefined;
    let fallbackReason: EmailFallbackClass | undefined; // C29: the class of the tenant-server failure, nothing else
    if (emailCfg) {
      try {
        assertSafeSmtpEndpoint(emailCfg.host, emailCfg.port);
        const from = emailCfg.fromEmail
          ? emailCfg.fromName
            ? `${emailCfg.fromName} <${emailCfg.fromEmail}>`
            : emailCfg.fromEmail
          : await this.getTenantFromAddress(emailCfg.user);
        // B468: smtpUser isn't guaranteed to be a usable From address
        // (SendGrid's "apikey", an SES key id, a CRLF-injection attempt that
        // sanitized down to nothing address-shaped) — report a clean
        // not-sent result instead of handing nodemailer a broken From, and
        // never fall through to Resend/platform SMTP for what is a
        // configuration problem, not a transient send failure.
        if (!from) {
          return {
            delivered: false,
            transport: "smtp",
            route: "tenant-smtp",
            error: "Set a From email in Settings → Email",
          };
        }
        const transport = this.createSendTransport(
          emailCfg.host,
          emailCfg.port,
          emailCfg.secure,
          emailCfg.user,
          emailCfg.pass,
        );
        const info = await this.smtpSendWithCc(
          transport,
          {
            from,
            to: params.to,
            subject: params.subject,
            html: params.html,
            text: params.text,
            replyTo,
            attachments: params.attachments,
            ...refHeaders,
          },
          ledger,
          "tenant-smtp",
        );
        this.logger.log(
          `Email sent via tenant SMTP to ${this.logRecipient(params.to)} — messageId: ${info.messageId}`,
        );
        return {
          delivered: true,
          transport: "smtp",
          route: "tenant-smtp",
          id: info.messageId,
        };
      } catch (err: any) {
        const rawMessage: string = err?.message ?? "SMTP send failed";
        smtpError = redactAddresses(rawMessage);
        smtpFallbackReason = mapSmtpError(err, emailCfg.host, emailCfg.port, emailCfg.user);
        fallbackReason = classifyFallbackReason(err);
        this.logger.error(
          `Tenant SMTP send failed [code=${err?.code ?? "unknown"}` +
            `${err?.responseCode ? ` responseCode=${err.responseCode}` : ""}]: ` +
            `${redactAddresses(rawMessage)}. Falling back to Resend. Mapped reason: ${smtpFallbackReason}`,
        );
      }
    }

    // 2. Try platform SMTP (Google Workspace mailbox) — the platform transport per the
    // owner's 2026-09-16 ruling. Mutually exclusive with Resend (constructor picks one),
    // so there is no cascading fallback between the two platform transports here. No
    // SSRF guard here (unlike tenant SMTP): host/port come from owner-set env vars, not
    // tenant-controlled input, and the local dev target (mailpit on port 1025) isn't in
    // the tenant-facing ALLOWED_SMTP_PORTS allow-list.
    if (this.platformSmtp) {
      try {
        const transport = this.createSendTransport(
          this.platformSmtp.host,
          this.platformSmtp.port,
          this.platformSmtp.secure,
          this.platformSmtp.user,
          this.platformSmtp.pass,
        );
        const from = await this.getPlatformSmtpFrom();
        const info = await this.smtpSendWithCc(
          transport,
          {
            from,
            to: params.to,
            subject: params.subject,
            html: params.html,
            replyTo,
            attachments: params.attachments,
            ...refHeaders,
          },
          ledger,
          "platform-smtp",
        );
        this.logger.log(
          `Email sent via platform SMTP to ${this.logRecipient(params.to)} — messageId: ${info.messageId}`,
        );
        return {
          delivered: true,
          transport: "smtp",
          route: "platform-smtp",
          id: info.messageId,
          smtpFallbackReason,
          fallbackReason,
          fromAddress: smtpFallbackReason ? this.addressOf(from) : undefined,
        };
      } catch (err: any) {
        const rawMessage: string = err?.message ?? "Platform SMTP send failed";
        const mapped = mapSmtpError(
          err,
          this.platformSmtp.host,
          this.platformSmtp.port,
          this.platformSmtp.user,
        );
        this.logger.error(
          `Platform SMTP send failed [code=${err?.code ?? "unknown"}]: ` +
            `${redactAddresses(rawMessage)}. Mapped reason: ${mapped}`,
        );
        return {
          delivered: false,
          transport: "smtp",
          route: "platform-smtp",
          error: smtpError ?? redactAddresses(rawMessage),
          smtpFallbackReason: smtpFallbackReason ?? mapped,
          fallbackReason,
        };
      }
    }

    // 3. Try platform Resend. The SDK returns `{data, error}` (it does NOT throw on an
    // API-level rejection like an unverified domain / bad key), so inspect `error`.
    if (this.resend) {
      try {
        const from = await this.getResendFrom();
        const result = await this.resend.emails.send({
          from,
          to: params.to,
          ...(ledger?.left.length ? { cc: ledger.left } : {}),
          subject: params.subject,
          html: params.html,
          text: params.text,
          replyTo,
          attachments: params.attachments?.map((a) => ({
            filename: a.filename,
            content: a.content,
          })),
          ...refHeaders,
        });
        if ((result as any)?.error) {
          const msg = (result as any).error?.message ?? "Resend rejected the message";
          this.logger.error(
            `Resend rejected email to ${this.logRecipient(params.to)}: ${redactAddresses(String(msg))}`,
          );
          return {
            delivered: false,
            transport: "resend",
            route: "resend",
            error: redactAddresses(String(msg)),
            smtpFallbackReason,
            fallbackReason,
          };
        }
        this.logger.log(
          `Email sent via Resend to ${this.logRecipient(params.to)} — id: ${(result.data as any)?.id}`,
        );
        if (ledger) settleCcSent(ledger, (result.data as any)?.id, "resend");
        // Resend rescued a failing tenant SMTP send — delivered:true is honest (the mail
        // DID go out), but smtpFallbackReason must still ride along: this is exactly the
        // case where, without it, nobody ever learns their own mailbox is broken. The From
        // identity silently changed too (tenant mailbox → platform address) — surface it.
        return {
          delivered: true,
          transport: "resend",
          route: "resend",
          id: (result.data as any)?.id,
          smtpFallbackReason,
          fallbackReason,
          fromAddress: smtpFallbackReason ? this.addressOf(from) : undefined,
        };
      } catch (err: any) {
        this.logger.error(
          `Failed to send email to ${this.logRecipient(params.to)}: ${redactAddresses(String(err?.message ?? ""))}`,
        );
        return {
          delivered: false,
          transport: "resend",
          route: "resend",
          error: redactAddresses(String(err?.message ?? "Resend send failed")),
          smtpFallbackReason,
          fallbackReason,
        };
      }
    }

    // 4. No transport configured — NOT delivered (was a silent mock "success").
    this.logger.warn(
      `[EMAIL NOT SENT] To: ${this.logRecipient(params.to)} | Subject: ${params.subject} — no SMTP or platform email is configured.`,
    );
    return {
      delivered: false,
      transport: emailCfg ? "smtp" : "none",
      route: "none",
      error: smtpError,
      smtpFallbackReason,
      fallbackReason,
    };
  }

  /**
   * Platform-only send — NEVER reads or uses a tenant's own SMTP config or branding
   * (unlike `send()`, which tries the tenant's own mailbox first). For security/account
   * mail (verification, password reset, invites, account/role-change notices — N2 ground
   * rule 1) and billing-lifecycle mail (N3), the sender must always be the bare platform
   * identity, never "<Business> via <platform name>" — `send()` reads `prisma.getTenantId()` on
   * every in-request call, including a tenant admin's own authenticated action, so routing
   * either kind of notification through `send()` would leave from the ACTING TENANT's own
   * mailbox. Merge of N2's and N3's independent copies (both added this method on separate
   * branches, as planned): platform SMTP (Google Workspace) is tried first, same as it is
   * in `send()` above, THEN Resend — N3's original Resend-only version left platformSmtp
   * unused here, which its own review flagged as a gap (a deploy with platformSmtp
   * configured but no Resend key would leave every N3 notification undelivered); folded in
   * as part of this merge rather than left dangling. `text` (N3's plain-text alternative)
   * is threaded through both transports.
   */
  async sendPlatform(
    params: {
      to: string;
      subject: string;
      html: string;
      text?: string;
      replyTo?: string;
      /** W-1464: the business this mail is about, or null for platform mail with none (owner alerts, demo booking). Required so the compiler finds every caller; never looked up from the recipient. */
      tenantId: string | null;
    },
    /** W-1286 (SA-1202 C4'): the reference header value of a recorded send; absent = no header. */
    refToken?: string,
  ): Promise<PlatformSendResult> {
    const { tenantId, ...mail } = params;
    // The wall (W-1464) runs here, beside the sentinel refusal that deliverPlatform also keeps.
    const held = await this.holdForTestBusiness(tenantId, mail.to);
    if (held) return held;
    return this.deliverPlatform(mail, refToken);
  }

  /** The platform transport chain itself. The wall has already run: in sendPlatform, or at the send() entry. */
  private async deliverPlatform(
    params: {
      to: string;
      subject: string;
      html: string;
      text?: string;
      replyTo?: string;
    },
    refToken?: string,
  ): Promise<PlatformSendResult> {
    const refHeaders = refToken ? { headers: { [DELIVERY_REF_HEADER]: refToken } } : {};
    // B460: the same one-line subject rule as send(); billing and account mail enter here, not there.
    params = { ...params, subject: headerSafeSubject(params.subject) };
    // Sentinel guard (#2854 Opus r2): sendPlatform is PUBLIC and called directly
    // (set-password / welcome / email-change / role-change, billing-notification,
    // onboarding) — it needs its own refusal, not just send()'s.
    const refusedTo = this.refuseSentinel(params.to);
    if (refusedTo) return refusedTo;
    // Never reads the request's tenant (see sendUnrecorded): the look is neutral.
    params = await this.ensureLayout(params, false);

    // 1. Platform SMTP (Google Workspace mailbox) — same transport as send()'s own
    // platform-SMTP step, but the From identity is always the bare platform address.
    if (this.platformSmtp) {
      try {
        const transport = this.createSendTransport(
          this.platformSmtp.host,
          this.platformSmtp.port,
          this.platformSmtp.secure,
          this.platformSmtp.user,
          this.platformSmtp.pass,
        );
        const info = await transport.sendMail({
          from: this.platformFrom,
          to: params.to,
          subject: params.subject,
          html: params.html,
          text: params.text,
          replyTo: params.replyTo,
          ...refHeaders,
        });
        this.logger.log(
          `Platform email sent via platform SMTP to ${this.logRecipient(params.to)} — messageId: ${info.messageId}`,
        );
        return { delivered: true, transport: "smtp", route: "platform-smtp", id: info.messageId };
      } catch (err: any) {
        const rawMessage: string = err?.message ?? "Platform SMTP send failed";
        this.logger.error(
          `Platform SMTP send failed [code=${err?.code ?? "unknown"}]: ${redactAddresses(rawMessage)}.`,
        );
        return {
          delivered: false,
          transport: "smtp",
          route: "platform-smtp",
          error: redactAddresses(rawMessage),
        };
      }
    }

    // 2. Platform Resend, bare platform From — never the tenant's own verified domain.
    if (this.resend) {
      try {
        const result = await this.resend.emails.send({
          from: this.platformFrom,
          to: params.to,
          subject: params.subject,
          html: params.html,
          text: params.text,
          replyTo: params.replyTo,
          ...refHeaders,
        });
        if ((result as any)?.error) {
          const msg = (result as any).error?.message ?? "Resend rejected the message";
          this.logger.error(
            `Resend rejected platform email to ${this.logRecipient(params.to)}: ${redactAddresses(String(msg))}`,
          );
          return {
            delivered: false,
            transport: "resend",
            route: "resend",
            error: redactAddresses(String(msg)),
          };
        }
        this.logger.log(
          `Platform email sent via Resend to ${this.logRecipient(params.to)} — id: ${(result.data as any)?.id}`,
        );
        return {
          delivered: true,
          transport: "resend",
          route: "resend",
          id: (result.data as any)?.id,
        };
      } catch (err: any) {
        this.logger.error(
          `Failed to send platform email to ${this.logRecipient(params.to)}: ${redactAddresses(String(err?.message ?? ""))}`,
        );
        return {
          delivered: false,
          transport: "resend",
          route: "resend",
          error: redactAddresses(String(err?.message ?? "Resend send failed")),
        };
      }
    }

    // 3. No platform transport configured.
    this.logger.warn(
      `[PLATFORM EMAIL NOT SENT] To: ${this.logRecipient(params.to)} | Subject: ${params.subject} — no platform SMTP or Resend configured.`,
    );
    return { delivered: false, transport: "none", route: "none" };
  }

  // ─── Email template ────────────────────────────────────────────────────────

  private buildInvoiceEmail(
    params: {
      customerName: string;
      invoiceNumber: string;
      issueDate: string;
      dueDate: string;
      paymentTermsLabel?: string | null;
      total: number;
      /** CONFIRMED-basis amount already collected (F03/R8) — see sendInvoice's doc. */
      totalPaid?: number;
      /** Confirmed CREDIT_NOTE applications (B421) — see sendInvoice's doc. */
      creditApplied?: number;
      /** Confirmed ADVANCE applications (B421) — see sendInvoice's doc. */
      advanceApplied?: number;
      /** Credit note numbers backing `creditApplied` (B421). */
      creditNoteNumbers?: string[];
      /** CONFIRMED-basis outstanding balance (F03/R8) — see sendInvoice's doc. */
      balanceDue?: number;
      items: {
        description: string;
        qty: number;
        unitPrice: number;
        subtotal: number;
        /** Suggested retail price snapshot, per PIECE — display-only, null renders nothing. */
        msrp?: number | null;
        /** Pre-promo/pre-adjustment per-unit price, for the strikethrough (F03/R9). */
        originalPrice?: number | null;
        priceType?: string | null;
        /** BUY_N_GET_M free units on this line — null/0 renders no note. */
        promoFreeUnits?: number | null;
        /** SA-1029: per-piece price beside a pack line (display only). */
        perBaseUnit?: PerBaseUnitPrice | null;
        /** units_v1/boxed split (B653) — null/null renders the bare `qty`, unchanged. */
        boxes?: number | null;
        pieces?: number | null;
        /** units_v1 sold-unit noun ("Case") — null/undefined defaults to "box"/"boxes". */
        unitLabel?: string | null;
        /** W-1185: what the "Items" count reads; see sendInvoice's item type. */
        unitsPerBox?: number | null;
        packLabel?: string | null;
        baseLabel?: string | null;
        unit?: string | null;
        systemKind?: string | null;
        /** W-1485: the line's frozen category label (sections of a grouped invoice). */
        productCategoryLabel?: string | null;
      }[];
      /** W-1485: "category" prints a heading per category; the stored subtotal gates the section totals. */
      sectionGrouping?: string | null;
      storedSubtotal?: number | null;
      /** W-1485: the tenant's hide-section-subtotals preference, as on the PDF (headings stay). */
      hideSectionSubtotals?: boolean;
      showCategorySummary?: boolean;
      pdfUrl?: string;
      isReminder?: boolean;
      /** I-120: the completion email's intro (see sendInvoice's doc). */
      completion?: { orderNumber: string };
      /** B1372 K2: see sendInvoice's doc; a reminder never passes it. */
      changedSinceSent?: string[];
      /** W-1443: the one plain line above the body of a staff copy ("You sent this invoice to ..."). */
      staffCopyNote?: string;
      /** Tenant's `invoice.hideOriginalPrice` — see sendInvoice's doc. */
      hideOriginalPrice?: boolean;
      /** Tenant's `invoice.hidePerPiece` — see sendInvoice's doc. */
      hidePerPiece?: boolean;
      /** R6a: see sendInvoice's doc; a reminder ignores both. */
      hideAmountPaid?: boolean;
      hideBalanceDue?: boolean;
      /** SA-1197: see sendInvoice's doc. */
      accountRows?: InvoiceAccountRow[];
      chargeRows?: { label: string; amount: number }[];
      /** Row 401: no Due Date / Terms rows for a paid-at-sale counter invoice — see sendInvoice's doc. */
      hideTerms?: boolean;
      /** W-1486: see sendInvoice's doc. */
      footerText?: string;
      hideDueTerms?: boolean;
      /** Deposit schedule (display-only, derived server-side) — null/absent renders nothing. */
      depositAmount?: number | null;
      depositDueDate?: string | null;
    },
    businessName: string,
    look?: EmailLook,
  ): { html: string; text: string } {
    const fmt = (n: number) =>
      new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(n);

    const showPerPiece = !params.hidePerPiece && params.items.some((i) => !!i.perBaseUnit);
    // B1372 K2: a sent invoice an edit turned back into a draft is re-issued as the updated copy, never silently
    const changedLines = params.isReminder
      ? []
      : (params.changedSinceSent ?? []).map(
          (n) => `Invoice ${n} changed since we last sent it. This is the updated copy.`,
        );
    // W-1485 PR-2c: a grouped invoice prints a heading per category (+ a subtotal when it reconciles; invoice-email-sections.ts)
    const sectionCols = showPerPiece ? 5 : 4;
    const sectionLabelCols = showPerPiece ? 4 : 3;
    const sectionCell =
      "padding:8px 12px;border-bottom:1px solid #f0f0f0;font-size:14px;color:#1D2A3D;font-weight:600;";
    const itemRows = emailSectionParts(
      params.items,
      params.sectionGrouping,
      params.storedSubtotal,
      !!params.hideSectionSubtotals,
    )
      .map((part) => {
        if (part.kind === "heading")
          return `<tr><td colspan="${sectionCols}" style="${sectionCell}background:#f9fafb;">${escapeHtml(part.title)}</td></tr>`;
        if (part.kind === "subtotal")
          return `<tr><td colspan="${sectionLabelCols}" style="${sectionCell}">${escapeHtml(part.title)} subtotal</td><td style="${sectionCell}text-align:right;">${fmt(part.total)}</td></tr>`;
        const it = part.item;
        // F03/R9 — mirrors the web invoice detail renderer and the PDF: name the
        // free units (a BOGO line's reduced subtotal otherwise reads as a pricing
        // error), and delegate the strikethrough decision to the SAME
        // `showOriginalPrice` helper the PDF uses, so the tenant's
        // hide-original-price setting and the MANUAL-upsell exception cannot drift
        // between the body and the PDF attached to the very same message.
        const freeUnits = it.promoFreeUnits != null ? Number(it.promoFreeUnits) : 0;
        const original = it.originalPrice != null ? Number(it.originalPrice) : null;
        const showOriginal = showOriginalPrice(it, !!params.hideOriginalPrice);
        return `
        <tr>
          <td style="padding:8px 12px;border-bottom:1px solid #f0f0f0;font-size:14px;color:#1D2A3D;">${escapeHtml(it.description)}</td>
          <td style="padding:8px 12px;border-bottom:1px solid #f0f0f0;font-size:14px;color:#1D2A3D;text-align:center;">${escapeHtml(qtyCellText(it))}${
            freeUnits > 0
              ? `<div style="font-size:11px;color:#b45309;font-weight:600;margin-top:2px;">${freeUnits} free</div>`
              : ""
          }</td>
          <td style="padding:8px 12px;border-bottom:1px solid #f0f0f0;font-size:14px;color:#1D2A3D;text-align:right;">${
            showOriginal
              ? `<s style="color:#9ca3af;font-weight:400;text-decoration:line-through;">${fmt(original as number)}</s><br/>`
              : ""
          }${fmt(it.unitPrice)}${
            it.msrp != null
              ? `<div style="font-size:11px;color:#9ca3af;font-weight:400;margin-top:2px;">MSRP ${fmt(it.msrp)}/${escapeHtml(baseUnitSuffix(it.perBaseUnit))}</div>`
              : ""
          }</td>${
            showPerPiece
              ? `
          <td style="padding:8px 12px;border-bottom:1px solid #f0f0f0;font-size:14px;color:#1D2A3D;text-align:right;">${it.perBaseUnit ? escapeHtml(formatPerBaseUnitPrice(it.perBaseUnit)) : ""}</td>`
              : ""
          }
          <td style="padding:8px 12px;border-bottom:1px solid #f0f0f0;font-size:14px;color:#1D2A3D;text-align:right;font-weight:600;">${fmt(it.subtotal)}</td>
        </tr>`;
      })
      .join("");
    // W-1367 PR-2: Summary by category, after the lines (same guard as the section subtotals)
    const categorySummary = emailCategorySummary(
      params.items,
      params.sectionGrouping,
      params.storedSubtotal,
      !!params.showCategorySummary,
    );
    const summaryRows = categorySummary
      ? `<tr><td colspan="${sectionCols}" style="padding:16px 12px 4px;font-size:12px;color:#6b7280;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;">Summary by category</td></tr>` +
        categorySummary
          .map(
            (r) =>
              `<tr><td colspan="${sectionLabelCols}" style="${sectionCell}">${escapeHtml(r.title)}</td><td style="${sectionCell}text-align:right;">${fmt(r.total)}</td></tr>`,
          )
          .join("")
      : "";
    const reminderBanner = params.isReminder
      ? `<div style="background:#fff7ed;border-left:4px solid #f97316;padding:12px 16px;margin-bottom:24px;border-radius:4px;">
           <p style="margin:0;font-size:14px;color:#9a3412;font-weight:600;">Payment Reminder</p>
           <p style="margin:4px 0 0;font-size:13px;color:#9a3412;">This invoice is overdue. Please arrange payment at your earliest convenience.</p>
         </div>`
      : "";

    // Deposit schedule banner — only when the invoice carries a deposit. The
    // remainder anchors to the invoice due date; amounts arrive pre-derived.
    const depositBanner =
      params.depositAmount != null && !params.hideTerms
        ? `<div style="background:#eef2ff;border-left:4px solid #6366f1;padding:12px 16px;margin-bottom:24px;border-radius:4px;">
           <p style="margin:0;font-size:14px;color:#3730a3;font-weight:600;">Deposit due${
             params.depositDueDate ? ` by ${escapeHtml(params.depositDueDate)}` : ""
           }: ${fmt(params.depositAmount)}</p>
           <p style="margin:4px 0 0;font-size:13px;color:#3730a3;">Remainder due by ${escapeHtml(params.dueDate)}.</p>
         </div>`
        : "";

    const pdfButton = params.pdfUrl
      ? `<a href="${escapeHtml(params.pdfUrl)}" style="display:inline-block;margin-top:8px;background:#f3f4f6;color:#374151;padding:8px 20px;border-radius:6px;font-size:13px;text-decoration:none;font-weight:500;">Download PDF</a>`
      : "";

    // F03/R1/R8/B102 — Amount Paid + Balance Due on the CONFIRMED (PAID) basis,
    // mirroring the PDF's totals box. A reminder must demand the true
    // outstanding balance, never the stale `total`: when the caller has
    // supplied `balanceDue`, that (not `total`) is what appears here — for a
    // reminder that is the whole point of the fix (B102). Callers that haven't
    // been updated yet (balanceDue undefined) keep the pre-F03 single
    // "Amount Due" = total row.
    const footSpan = showPerPiece ? 4 : 3;
    // R6a: a switch drops its line only (never a figure); a reminder exists to ask for the balance, so it ignores both.
    const dropPaid = !!params.hideAmountPaid && !params.isReminder;
    const hideDueLines = !!params.hideTerms || (!!params.hideDueTerms && !params.isReminder); // W-1486: the two rows only
    const dropBalance = !!params.hideBalanceDue && !params.isReminder;
    const footerText = params.isReminder ? "" : (params.footerText ?? "").trim(); // W-1486: the invoice email only
    const amountPaidRow =
      !dropPaid && params.totalPaid != null && params.totalPaid > 0
        ? `<tr>
                <td colspan="${footSpan}" style="padding:8px 12px;font-size:13px;font-weight:600;color:#16a34a;text-align:right;">Amount Paid</td>
                <td style="padding:8px 12px;font-size:14px;font-weight:600;color:#16a34a;text-align:right;">${fmt(params.totalPaid)}</td>
              </tr>`
        : "";
    // B421: a credit note or advance reduces the balance but is never cash the
    // customer paid — neutral styling (never the Amount Paid green), same
    // customer-facing wording as the PDF ("Credit issued — CN-…").
    const creditNoteLabel =
      params.creditNoteNumbers && params.creditNoteNumbers.length > 0
        ? `Credit issued — ${params.creditNoteNumbers.join(", ")}`
        : "Credit issued";
    const creditAppliedRow =
      params.creditApplied != null && params.creditApplied > 0
        ? `<tr>
                <td colspan="${footSpan}" style="padding:8px 12px;font-size:13px;font-weight:600;color:#374151;text-align:right;">${escapeHtml(creditNoteLabel)}</td>
                <td style="padding:8px 12px;font-size:14px;font-weight:600;color:#374151;text-align:right;">${fmt(params.creditApplied)}</td>
              </tr>`
        : "";
    const advanceAppliedRow =
      params.advanceApplied != null && params.advanceApplied > 0
        ? `<tr>
                <td colspan="${footSpan}" style="padding:8px 12px;font-size:13px;font-weight:600;color:#374151;text-align:right;">Advance applied</td>
                <td style="padding:8px 12px;font-size:14px;font-weight:600;color:#374151;text-align:right;">${fmt(params.advanceApplied)}</td>
              </tr>`
        : "";
    // W-1185: the item count opens the footer (lines, boxes, named units, pieces; never added together).
    const itemCount = formatInvoiceLineCounts(params.items);
    const itemCountRow = `<tr>
                <td colspan="${footSpan}" style="padding:8px 12px;font-size:13px;font-weight:600;color:#374151;text-align:right;">Items</td>
                <td style="padding:8px 12px;font-size:14px;font-weight:600;color:#374151;text-align:right;">${escapeHtml(itemCount)}</td>
              </tr>`;
    const chargeRows = params.chargeRows ?? []; // W-3270
    const chargeRowsHtml = chargeRows
      .map(
        (r) => `<tr>
                <td colspan="${footSpan}" style="padding:8px 12px;font-size:13px;font-weight:600;color:#374151;text-align:right;">${escapeHtml(r.label)}</td>
                <td style="padding:8px 12px;font-size:14px;font-weight:600;color:#374151;text-align:right;">${fmt(r.amount)}</td>
              </tr>`,
      )
      .join("");
    // R6a + owner 2026-11-18 22:28Z ("Keep Total in place"): with Balance Due off the invoice Total prints above the
    // Paid / credit / advance lines, and nothing takes the Balance Due spot at the bottom.
    const totalRow = `<tr>
                <td colspan="${footSpan}" style="padding:8px 12px;font-size:14px;font-weight:700;color:#1D2A3D;text-align:right;">Total</td>
                <td style="padding:8px 12px;font-size:15px;font-weight:700;color:#1D2A3D;text-align:right;">${fmt(params.total)}</td>
              </tr>`;
    // SA-1197: the account block under Balance Due, neutral (never the danger or success colour), smaller; the rows and their
    // words are the server's (accountBlockRows, C5/C12). A reminder prints none (C13).
    const accountRows = params.isReminder ? [] : (params.accountRows ?? []);
    const accountRowsHtml = accountRows
      .map(
        (r) => `<tr>
                <td colspan="${footSpan}" style="padding:6px 12px;font-size:12px;font-weight:${r.kind === "heading" ? 700 : 500};color:#4b5563;text-align:right;">${escapeHtml(r.label)}</td>
                <td style="padding:6px 12px;font-size:13px;font-weight:600;color:#4b5563;text-align:right;">${r.amount == null ? "" : fmt(r.amount)}</td>
              </tr>`,
      )
      .join("");
    const totalsFooter =
      params.balanceDue != null
        ? `${itemCountRow}${chargeRowsHtml}${dropBalance ? totalRow : ""}${amountPaidRow}${creditAppliedRow}${advanceAppliedRow}${
            dropBalance
              ? ""
              : `
              <tr style="background:#f9fafb;">
                <td colspan="${footSpan}" style="padding:12px;font-size:14px;font-weight:700;color:#1D2A3D;text-align:right;">Balance Due</td>
                <td style="padding:12px;font-size:16px;font-weight:700;color:${params.balanceDue > 0 ? "#dc2626" : "#16a34a"};text-align:right;">${fmt(params.balanceDue)}</td>
              </tr>`
          }${accountRowsHtml}`
        : `${itemCountRow}${chargeRowsHtml}<tr style="background:#f9fafb;">
                <td colspan="${footSpan}" style="padding:12px;font-size:14px;font-weight:700;color:#1D2A3D;text-align:right;">Amount Due</td>
                <td style="padding:12px;font-size:16px;font-weight:700;color:#1D2A3D;text-align:right;">${fmt(params.total)}</td>
              </tr>`;

    const staffNoteHtml = params.staffCopyNote
      ? `<p style="margin:0 0 16px;font-size:13px;color:#6b7280;" data-staff-copy>${escapeHtml(params.staffCopyNote)}</p>`
      : "";
    const bodyHtml = `
          ${staffNoteHtml}
          ${reminderBanner}
          ${depositBanner}
          <p style="margin:0 0 8px;font-size:15px;color:#6b7280;">Dear ${escapeHtml(params.customerName)},</p>
          <p style="margin:0 0 24px;font-size:15px;color:#374151;">
            ${params.completion ? "Your order is complete. Your invoice is attached." : params.isReminder ? "This is a reminder that the following invoice is outstanding." : "Please find your invoice details below."}
          </p>
          ${changedLines.map((line) => `<p style="margin:0 0 24px;font-size:15px;color:#374151;" data-changed-since-sent>${escapeHtml(line)}</p>`).join("")}

          <!-- Invoice meta -->
          <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:24px;">
            <tr>
              <td style="font-size:13px;color:#6b7280;">Invoice No.</td>
              <td style="font-size:13px;color:#1D2A3D;font-weight:600;text-align:right;">${escapeHtml(params.invoiceNumber)}</td>
            </tr>
            <tr>
              <td style="font-size:13px;color:#6b7280;padding-top:6px;">Issue Date</td>
              <td style="font-size:13px;color:#1D2A3D;text-align:right;padding-top:6px;">${escapeHtml(params.issueDate)}</td>
            </tr>
            ${
              hideDueLines
                ? ""
                : `<tr>
              <td style="font-size:13px;color:#6b7280;padding-top:6px;">Due Date</td>
              <td style="font-size:13px;color:#1D2A3D;font-weight:600;text-align:right;padding-top:6px;${params.isReminder ? "color:#dc2626;" : ""}">${escapeHtml(params.dueDate)}</td>
            </tr>`
            }
            ${
              params.paymentTermsLabel && !hideDueLines
                ? `<tr>
              <td style="font-size:13px;color:#6b7280;padding-top:6px;">Terms</td>
              <td style="font-size:13px;color:#1D2A3D;text-align:right;padding-top:6px;">${escapeHtml(params.paymentTermsLabel)}</td>
            </tr>`
                : ""
            }
          </table>

          <!-- Line items -->
          <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #f0f0f0;border-radius:8px;overflow:hidden;margin-bottom:24px;">
            <thead>
              <tr style="background:#f9fafb;">
                <th style="padding:10px 12px;font-size:12px;font-weight:600;color:#6b7280;text-align:left;text-transform:uppercase;letter-spacing:0.5px;">Item</th>
                <th style="padding:10px 12px;font-size:12px;font-weight:600;color:#6b7280;text-align:center;text-transform:uppercase;letter-spacing:0.5px;">Qty</th>
                <th style="padding:10px 12px;font-size:12px;font-weight:600;color:#6b7280;text-align:right;text-transform:uppercase;letter-spacing:0.5px;">Price</th>${
                  showPerPiece
                    ? `
                <th style="padding:10px 12px;font-size:12px;font-weight:600;color:#6b7280;text-align:right;text-transform:uppercase;letter-spacing:0.5px;">Per piece</th>`
                    : ""
                }
                <th style="padding:10px 12px;font-size:12px;font-weight:600;color:#6b7280;text-align:right;text-transform:uppercase;letter-spacing:0.5px;">Total</th>
              </tr>
            </thead>
            <tbody>${itemRows}${summaryRows}</tbody>
            <tfoot>
              ${totalsFooter}
            </tfoot>
          </table>

          ${pdfButton}

          <p style="margin:24px 0 0;font-size:14px;color:#6b7280;">
            If you have any questions about this invoice, please don't hesitate to contact us.
          </p>${
            footerText
              ? `<p style="margin:16px 0 0;font-size:13px;color:#6b7280;white-space:pre-line;">${escapeHtml(footerText)}</p>`
              : ""
          }`;

    // Plain-text alternative — built from the same figures, not derived from the HTML
    // above, so a tag-stripping approximation can never silently drop a dollar figure.
    const bodyText: string[] = [];
    if (params.staffCopyNote) bodyText.push(headerSafeSubject(params.staffCopyNote));
    if (params.isReminder) {
      bodyText.push(
        "Payment Reminder: This invoice is overdue. Please arrange payment at your earliest convenience.",
      );
    }
    if (params.depositAmount != null && !params.hideTerms) {
      bodyText.push(
        `Deposit due${params.depositDueDate ? ` by ${params.depositDueDate}` : ""}: ${fmt(params.depositAmount)}. Remainder due by ${params.dueDate}.`,
      );
    }
    bodyText.push(`Dear ${params.customerName},`);
    bodyText.push(
      params.completion
        ? "Your order is complete. Your invoice is attached."
        : params.isReminder
          ? "This is a reminder that the following invoice is outstanding."
          : "Please find your invoice details below.",
    );
    bodyText.push(...changedLines);
    bodyText.push(
      [
        `Invoice No. ${params.invoiceNumber}`,
        `Issue Date: ${params.issueDate}`,
        hideDueLines ? null : `Due Date: ${params.dueDate}`,
        params.paymentTermsLabel && !hideDueLines ? `Terms: ${params.paymentTermsLabel}` : null,
      ]
        .filter(Boolean)
        .join("\n"),
    );
    bodyText.push(
      emailSectionParts(
        params.items,
        params.sectionGrouping,
        params.storedSubtotal,
        !!params.hideSectionSubtotals,
      )
        .map((part) => {
          if (part.kind === "heading") return part.title;
          if (part.kind === "subtotal") return `${part.title} subtotal: ${fmt(part.total)}`;
          const it = part.item;
          const freeUnits = it.promoFreeUnits != null ? Number(it.promoFreeUnits) : 0;
          return `${it.description} — qty ${qtyCellText(it)}${freeUnits > 0 ? ` (${freeUnits} free)` : ""} @ ${fmt(it.unitPrice)}${showPerPiece && it.perBaseUnit ? ` (${formatPerBaseUnitPrice(it.perBaseUnit)})` : ""} = ${fmt(it.subtotal)}`;
        })
        .join("\n"),
    );
    const textSummary = emailCategorySummary(
      params.items,
      params.sectionGrouping,
      params.storedSubtotal,
      !!params.showCategorySummary,
    );
    if (textSummary)
      bodyText.push(
        ["Summary by category", ...textSummary.map((r) => `${r.title}: ${fmt(r.total)}`)].join(
          "\n",
        ),
      );
    bodyText.push(`Items: ${itemCount}`);
    const totalsLines = chargeRows.map((r) => `${r.label}: ${fmt(r.amount)}`);
    // Owner 2026-11-18 22:28Z: Balance Due off keeps the invoice Total in place, above the Paid / credit lines.
    if (dropBalance && params.balanceDue != null) totalsLines.push(`Total: ${fmt(params.total)}`);
    if (!dropPaid && params.totalPaid != null && params.totalPaid > 0)
      totalsLines.push(`Amount Paid: ${fmt(params.totalPaid)}`);
    if (params.creditApplied != null && params.creditApplied > 0)
      totalsLines.push(`${creditNoteLabel}: ${fmt(params.creditApplied)}`);
    if (params.advanceApplied != null && params.advanceApplied > 0)
      totalsLines.push(`Advance applied: ${fmt(params.advanceApplied)}`);
    if (params.balanceDue == null) totalsLines.push(`Amount Due: ${fmt(params.total)}`);
    else if (!dropBalance) totalsLines.push(`Balance Due: ${fmt(params.balanceDue)}`);
    if (params.balanceDue != null)
      for (const r of accountRows)
        totalsLines.push(r.amount == null ? r.label : `${r.label}: ${fmt(r.amount)}`);
    if (totalsLines.length > 0) bodyText.push(totalsLines.join("\n"));
    if (params.pdfUrl) bodyText.push(`Download PDF: ${params.pdfUrl}`);
    bodyText.push(
      "If you have any questions about this invoice, please don't hesitate to contact us.",
    );
    if (footerText) bodyText.push(footerText);

    return renderBrandedEmail({
      look,
      heading: "Invoice",
      bodyHtml,
      bodyText,
      footerNote: endSentence(
        look?.kind !== "neutral"
          ? `This is an automated email from ${businessName}`
          : "This is an automated email",
      ),
    });
  }

  // ─── Buyer account merge verification email ────────────────────────────────

  async sendMergeVerificationEmail(params: {
    to: string; // secondary account's email
    primaryEmail: string; // the primary account requesting the merge
    verifyUrl: string; // one-click verification link
  }): Promise<{
    delivered: boolean;
    transport: "mailbox" | "smtp" | "resend" | "none";
    error?: string;
  }> {
    const body = `<p style="margin:0 0 16px;font-size:15px;color:#374151;">Hi,</p>
    <p style="margin:0 0 16px;font-size:15px;color:#374151;">
      An account merge request has been submitted. The account signed in as <strong>${escapeHtml(params.primaryEmail)}</strong> wants
      to merge <strong>this account</strong> (${escapeHtml(params.to)}) into it. After the merge, you'll only need to use the other
      email to sign in.
    </p>
    <p style="margin:0 0 24px;font-size:15px;color:#374151;">
      If you own both accounts and want to proceed, click the button below to confirm ownership of this account.
    </p>
    ${renderBrandButton("Confirm — I own this account", params.verifyUrl)}
    <p style="margin:24px 0 0;font-size:13px;color:#9ca3af;">
      This link expires in 24 hours. If you did not request this merge, you can safely ignore this email — your account will not be affected.
    </p>`;
    const { html, text } = renderBrandedEmail({
      headerHtml: brandHeaderHtml(),
      heading: "Account Merge Request",
      bodyHtml: body,
      bodyText: [
        "Hi,",
        `An account merge request has been submitted. The account signed in as ${params.primaryEmail} wants to merge this account (${params.to}) into it. After the merge, you'll only need to use the other email to sign in.`,
        "If you own both accounts and want to proceed, confirm ownership of this account here:",
        params.verifyUrl,
        "This link expires in 24 hours. If you did not request this merge, you can safely ignore this email — your account will not be affected.",
      ],
      footerNote: `${BRAND.name} Platform — this is an automated security email.`,
    });

    // Return the honest send result so the caller can avoid claiming the verification
    // email "has been sent" when it hasn't (R5).
    // Security review Phase 2: account-merge verification is security mail — platform sender
    // only, never a tenant's connected mailbox/SMTP.
    return this.send({
      // a buyer account is global: it belongs to no business.
      tenantId: null,
      to: params.to,
      subject: `Confirm account merge — ${BRAND.name}`,
      html,
      text,
      senderClass: "platform",
    });
  }

  // ─── Buyer account merge completion email ──────────────────────────────────

  async sendMergeCompleteEmail(params: {
    primaryEmail: string;
    secondaryEmail: string;
    primaryName: string;
  }) {
    // Built directly for each recipient (rather than one render + string-replace on the
    // primary's HTML) so the plain-text alternative can be built the same way, in parallel,
    // without a second layer of substitutions on top of the first — the final copy for
    // each recipient is unchanged from before this restyle.
    const closing = (
      greeting: string,
      signInLine: string,
    ) => `<p style="margin:0 0 16px;font-size:15px;color:#374151;">${escapeHtml(greeting)}</p>
    <p style="margin:0 0 16px;font-size:15px;color:#374151;">
      Your two ${escapeHtml(BRAND.name)} buyer accounts have been successfully merged.
    </p>
    <ul style="margin:0 0 16px;padding-left:20px;font-size:15px;color:#374151;">
      <li><strong>Active account:</strong> ${escapeHtml(params.primaryEmail)}</li>
      <li><strong>Deactivated account:</strong> ${escapeHtml(params.secondaryEmail)}</li>
    </ul>
    <p style="margin:0 0 16px;font-size:15px;color:#374151;">
      All your seller connections from the deactivated account have been transferred to your active account.
      ${signInLine}
    </p>
    <p style="margin:0;font-size:13px;color:#9ca3af;">
      If you did not request this change, contact our support team immediately.
    </p>`;

    const primary = renderBrandedEmail({
      headerHtml: brandHeaderHtml(),
      heading: "Accounts Merged",
      bodyHtml: closing(
        `Hi ${params.primaryName},`,
        `You can now sign in with <strong>${escapeHtml(params.primaryEmail)}</strong> to access everything in one place.`,
      ),
      bodyText: [
        `Hi ${params.primaryName},`,
        `Your two ${BRAND.name} buyer accounts have been successfully merged.`,
        `Active account: ${params.primaryEmail}`,
        `Deactivated account: ${params.secondaryEmail}`,
        `All your seller connections from the deactivated account have been transferred to your active account. You can now sign in with ${params.primaryEmail} to access everything in one place.`,
        "If you did not request this change, contact our support team immediately.",
      ],
      footerNote: `${BRAND.name} Platform — automated notification.`,
    });
    await this.send({
      // a buyer account is global: it belongs to no business.
      tenantId: null,
      to: params.primaryEmail,
      subject: `Your accounts have been merged — ${BRAND.name}`,
      html: primary.html,
      text: primary.text,
    });

    // Also notify the secondary inbox (in case the buyer checks it) — same facts, addressed
    // generically (no name on file for this side) and naming which account to use going forward.
    const secondary = renderBrandedEmail({
      headerHtml: brandHeaderHtml(),
      heading: "Accounts Merged",
      bodyHtml: closing(
        "Hi,",
        `Please use <strong>${escapeHtml(params.primaryEmail)}</strong> to sign in going forward. This account (${escapeHtml(params.secondaryEmail)}) is now deactivated.`,
      ),
      bodyText: [
        "Hi,",
        `Your two ${BRAND.name} buyer accounts have been successfully merged.`,
        `Active account: ${params.primaryEmail}`,
        `Deactivated account: ${params.secondaryEmail}`,
        `All your seller connections from the deactivated account have been transferred to your active account. Please use ${params.primaryEmail} to sign in going forward. This account (${params.secondaryEmail}) is now deactivated.`,
        "If you did not request this change, contact our support team immediately.",
      ],
      footerNote: `${BRAND.name} Platform — automated notification.`,
    });
    await this.send({
      // a buyer account is global: it belongs to no business.
      tenantId: null,
      to: params.secondaryEmail,
      subject: `This account has been merged — ${BRAND.name}`,
      html: secondary.html,
      text: secondary.text,
    });
  }

  // ─── N2: account + invite emails (staff invite, admin reset, email/role change) ────

  /**
   * Staff invite (createOperator) and the set-password link of an admin-triggered reset share this one template, the
   * same single-use link. `kind: "reset"` is the wording for a platform administrator's reset of a business admin
   * (it names the business); no kind is the invite text.
   */
  async sendSetPasswordEmail(params: {
    to: string;
    tenantId: string | null;
    username: string;
    setPasswordUrl: string;
    expiryHours: number;
    /** "reset": a platform administrator reset it. "team-reset": the business's own administrator did. */
    kind?: "invite" | "reset" | "team-reset";
    /** Named in the reset wordings; ignored by the invite. */
    businessName?: string;
  }) {
    const platformReset = params.kind === "reset";
    const reset = platformReset || params.kind === "team-reset";
    const business =
      params.businessName ?? (reset && !platformReset ? "your business" : "business");
    // One interpolation of the hours in the html (the B809 allow-list counts it): only the words around it differ.
    const expiryLead = reset ? "This link works for" : "This link expires in";
    const resetTail = `If you didn't ask for this, contact ${BRAND.name} support.`;
    const inviteTail = "If you weren't expecting this, contact your administrator.";
    const expiryTail = reset ? resetTail : inviteTail;
    const expiryTailHtml = reset ? escapeHtml(resetTail) : inviteTail;
    const actor = (cap: boolean) =>
      platformReset
        ? `${cap ? "A" : "a"} ${BRAND.name} administrator reset the password for your ${business} account.`
        : `${cap ? "An" : "an"} administrator of ${business} reset the password for your account.`;
    const resetSentence = `${actor(false)} Choose a new password with the link below. ${expiryLead} ${params.expiryHours} hours. ${expiryTail}`;
    const intro = reset
      ? `${escapeHtml(actor(true))} Choose a new password with the button below.`
      : `Your ${escapeHtml(BRAND.name)} account is ready. Click below to set your password and finish signing in.`;
    const body = `<p style="margin:0 0 16px;font-size:15px;color:#374151;">Hi ${escapeHtml(params.username)},</p>
    <p style="margin:0 0 16px;font-size:15px;color:#374151;">
      ${intro}
    </p>
    ${renderBrandButton(reset ? "Choose a new password" : "Set your password", params.setPasswordUrl)}
    <p style="margin:24px 0 0;font-size:13px;color:#9ca3af;">
      ${expiryLead} ${params.expiryHours} hours. ${expiryTailHtml}
    </p>`;
    const { html, text } = renderBrandedEmail({
      headerHtml: brandHeaderHtml(),
      heading: reset ? "Reset your password" : "Set your password",
      bodyHtml: body,
      bodyText: reset
        ? [`Hi ${params.username}, ${resetSentence}`, params.setPasswordUrl]
        : [
            `Hi ${params.username},`,
            `Your ${BRAND.name} account is ready. Set your password here to finish signing in:`,
            params.setPasswordUrl,
            `${expiryLead} ${params.expiryHours} hours. ${expiryTail}`,
          ],
      footerNote: `${BRAND.name} Platform — this is an automated account email.`,
    });
    return this.sendPlatform({
      to: params.to,
      tenantId: params.tenantId,
      subject: reset ? `Reset your ${BRAND.name} password` : `Set your ${BRAND.name} password`,
      html,
      text,
    });
  }

  /**
   * #2439: the new-workspace welcome email. It carries the workspace, the username, a single-use
   * set-password link (never a password), the login URL and — when self-serve checkout is allowed
   * for the plan — a STABLE "Pay now" link (login → the Billing page, which mints a fresh Stripe
   * checkout on click), so nothing in it goes stale in 24h. Platform sender only.
   */
  async sendTenantWelcomeEmail(params: {
    to: string;
    tenantId: string | null;
    username: string;
    businessName: string;
    workspace: string;
    setPasswordUrl: string;
    expiryHours: number;
    loginUrl: string;
    payUrl: string | null;
    trialDays: number;
  }) {
    const p = (html: string) =>
      `<p style="margin:0 0 16px;font-size:15px;color:#374151;">${html}</p>`;
    const paySection = params.payUrl
      ? `${p(
          params.trialDays === 0
            ? "Complete payment to activate your workspace:"
            : `Your trial runs for ${params.trialDays} days. Complete payment any time to keep going:`,
        )}
    ${renderBrandButton("Pay now", params.payUrl)}
    ${p('<span style="font-size:13px;color:#6b7280;">Sign in, then you\'ll go straight to billing.</span>')}`
      : "";
    const body = `${p(`Hi ${escapeHtml(params.username)},`)}
    ${p(`Your ${escapeHtml(BRAND.name)} workspace for <strong>${escapeHtml(params.businessName)}</strong> is ready.`)}
    ${p(`<strong>Workspace:</strong> ${escapeHtml(params.workspace)}<br/><strong>Username:</strong> ${escapeHtml(params.username)}`)}
    ${p("Start by setting your password:")}
    ${renderBrandButton("Set your password", params.setPasswordUrl)}
    ${p(`<span style="font-size:13px;color:#6b7280;">This link works once and expires in ${params.expiryHours} hours.</span>`)}
    ${renderBrandButton("Sign in", params.loginUrl)}
    ${paySection}`;
    const { html, text } = renderBrandedEmail({
      headerHtml: brandHeaderHtml(),
      heading: `Your ${BRAND.name} workspace is ready`,
      bodyHtml: body,
      bodyText: [
        `Hi ${params.username},`,
        `Your ${BRAND.name} workspace for ${params.businessName} is ready.`,
        `Workspace: ${params.workspace}`,
        `Username: ${params.username}`,
        `Set your password (works once, expires in ${params.expiryHours} hours): ${params.setPasswordUrl}`,
        `Sign in: ${params.loginUrl}`,
        ...(params.payUrl
          ? [`Pay now (sign in, then you'll go straight to billing): ${params.payUrl}`]
          : []),
      ],
      footerNote: `${BRAND.name} Platform — this is an automated account email.`,
    });
    return this.sendPlatform({
      to: params.to,
      tenantId: params.tenantId,
      subject: `Welcome to ${BRAND.name} — your ${params.businessName} workspace is ready`,
      html,
      text,
    });
  }

  /** Notice to a user's OLD address after their login email is changed — never opt-out. */
  async sendEmailChangedNotice(params: {
    to: string;
    tenantId: string | null;
    username: string;
    newEmail: string;
  }) {
    const body = `<p style="margin:0 0 16px;font-size:15px;color:#374151;">Hi ${escapeHtml(params.username)},</p>
    <p style="margin:0 0 16px;font-size:15px;color:#374151;">
      Your ${escapeHtml(BRAND.name)} login email was changed to <strong>${escapeHtml(params.newEmail)}</strong>.
    </p>
    <p style="margin:0;font-size:13px;color:#9ca3af;">
      If you didn't make this change, contact your administrator immediately.
    </p>`;
    const { html, text } = renderBrandedEmail({
      headerHtml: brandHeaderHtml(),
      heading: "Login email changed",
      bodyHtml: body,
      bodyText: [
        `Hi ${params.username},`,
        `Your ${BRAND.name} login email was changed to ${params.newEmail}.`,
        "If you didn't make this change, contact your administrator immediately.",
      ],
      footerNote: `${BRAND.name} Platform — this is an automated account email.`,
    });
    return this.sendPlatform({
      to: params.to,
      tenantId: params.tenantId,
      subject: `Your ${BRAND.name} login email was changed`,
      html,
      text,
    });
  }

  /** Confirmation to a user's NEW address once it becomes their login email. */
  async sendEmailChangeConfirmation(params: {
    to: string;
    tenantId: string | null;
    username: string;
  }) {
    const body = `<p style="margin:0 0 16px;font-size:15px;color:#374151;">Hi ${escapeHtml(params.username)},</p>
    <p style="margin:0;font-size:15px;color:#374151;">
      This address is now your ${escapeHtml(BRAND.name)} login email.
    </p>`;
    const { html, text } = renderBrandedEmail({
      headerHtml: brandHeaderHtml(),
      heading: "This is now your login email",
      bodyHtml: body,
      bodyText: [`Hi ${params.username},`, `This address is now your ${BRAND.name} login email.`],
      footerNote: `${BRAND.name} Platform — this is an automated account email.`,
    });
    return this.sendPlatform({
      to: params.to,
      tenantId: params.tenantId,
      subject: `This is now your ${BRAND.name} login email`,
      html,
      text,
    });
  }

  /**
   * B461 (SA-1116): to the NEW address of a held login-email change. The link confirms that this mailbox is the
   * account's login email; nothing changes until it is used. Platform sender only, never opt-out.
   */
  async sendEmailChangeLink(params: {
    to: string;
    tenantId: string | null;
    username: string;
    confirmUrl: string;
    expiryHours: number;
  }) {
    const body = `<p style="margin:0 0 16px;font-size:15px;color:#374151;">Hi ${escapeHtml(params.username)},</p>
    <p style="margin:0 0 16px;font-size:15px;color:#374151;">
      A change was requested to use this address as the login email for your ${escapeHtml(BRAND.name)} account. Confirm it to finish the change.
    </p>
    ${renderBrandButton("Confirm this address", params.confirmUrl)}
    <p style="margin:24px 0 0;font-size:13px;color:#9ca3af;">
      This link works once and expires in ${params.expiryHours} hours. If you weren't expecting this, ignore this email and nothing changes.
    </p>`;
    const { html, text } = renderBrandedEmail({
      headerHtml: brandHeaderHtml(),
      heading: "Confirm your new login email",
      bodyHtml: body,
      bodyText: [
        `Hi ${params.username},`,
        `A change was requested to use this address as the login email for your ${BRAND.name} account. Confirm it to finish the change:`,
        params.confirmUrl,
        `This link works once and expires in ${params.expiryHours} hours. If you weren't expecting this, ignore this email and nothing changes.`,
      ],
      footerNote: `${BRAND.name} Platform — this is an automated account email.`,
    });
    return this.sendPlatform({
      to: params.to,
      tenantId: params.tenantId,
      subject: `Confirm your new ${BRAND.name} login email`,
      html,
      text,
    });
  }

  /**
   * B461 (SA-1116): to the OLD address when a login-email change is requested. The new address is masked. Nothing has
   * changed yet; the account keeps this address unless the new one confirms. Platform sender only, never opt-out.
   */
  async sendEmailChangeRequestedNotice(params: {
    to: string;
    tenantId: string | null;
    username: string;
    maskedNewEmail: string;
  }) {
    const body = `<p style="margin:0 0 16px;font-size:15px;color:#374151;">Hi ${escapeHtml(params.username)},</p>
    <p style="margin:0 0 16px;font-size:15px;color:#374151;">
      A change of your ${escapeHtml(BRAND.name)} login email to <strong>${escapeHtml(params.maskedNewEmail)}</strong> was requested. Your login email stays this address until the new one confirms.
    </p>
    <p style="margin:0;font-size:13px;color:#9ca3af;">
      If you made or expected this change, you don't need to do anything. If you didn't, contact your administrator.
    </p>`;
    const { html, text } = renderBrandedEmail({
      headerHtml: brandHeaderHtml(),
      heading: "A login email change was requested",
      bodyHtml: body,
      bodyText: [
        `Hi ${params.username},`,
        `A change of your ${BRAND.name} login email to ${params.maskedNewEmail} was requested. Your login email stays this address until the new one confirms.`,
        "If you made or expected this change, you don't need to do anything. If you didn't, contact your administrator.",
      ],
      footerNote: `${BRAND.name} Platform — this is an automated account email.`,
    });
    return this.sendPlatform({
      to: params.to,
      tenantId: params.tenantId,
      subject: `A change to your ${BRAND.name} login email was requested`,
      html,
      text,
    });
  }
  /** Notice to a user when an operator/admin changes their role — never opt-out. */
  async sendRoleChangedNotice(params: {
    to: string;
    tenantId: string | null;
    username: string;
    oldRole: string;
    newRole: string;
    changedBy: string;
  }) {
    const body = `<p style="margin:0 0 16px;font-size:15px;color:#374151;">Hi ${escapeHtml(params.username)},</p>
    <p style="margin:0;font-size:15px;color:#374151;">
      Your ${escapeHtml(BRAND.name)} role was changed from <strong>${escapeHtml(params.oldRole)}</strong> to
      <strong>${escapeHtml(params.newRole)}</strong> by ${escapeHtml(params.changedBy)}.
    </p>`;
    const { html, text } = renderBrandedEmail({
      headerHtml: brandHeaderHtml(),
      heading: "Your role was changed",
      bodyHtml: body,
      bodyText: [
        `Hi ${params.username},`,
        `Your ${BRAND.name} role was changed from ${params.oldRole} to ${params.newRole} by ${params.changedBy}.`,
      ],
      footerNote: `${BRAND.name} Platform — this is an automated account email.`,
    });
    return this.sendPlatform({
      to: params.to,
      tenantId: params.tenantId,
      subject: `Your ${BRAND.name} role was changed`,
      html,
      text,
    });
  }

  // ─── F-10a: connected mailbox revoked (platform-sent, tenant-admin-facing) ─────

  /**
   * Tells a tenant admin that the platform can no longer send from their connected Gmail/Outlook
   * mailbox (`MailboxAlertService`, once per revocation). ALWAYS the platform sender class: the
   * mailbox this is about is exactly the one that can't send, and the notice is the platform talking
   * to its own customer, not tenant-branded mail — so it never reaches the connected mailbox or
   * the tenant's SMTP, whatever tenant context is active. The words come from
   * `mailboxRevokedCopy`, the same source as the in-app notification. Never throws (`send()` is
   * honest-by-result).
   */
  async sendMailboxRevokedNotice(params: {
    tenantId: string;
    to: string;
    username: string;
    accountEmail: string;
    provider: "GOOGLE" | "MICROSOFT";
    /** Whether a fallback sender exists (`isEmailConfigured()`), so the copy never promises one
     *  that doesn't. */
    hasFallback: boolean;
  }) {
    const copy = mailboxRevokedCopy(params);
    // The same destination MailboxController sends the admin back to after (re)connecting.
    const settingsUrl = `${(this.config.get<string>("WEB_URL") ?? "http://localhost:3001").replace(/\/$/, "")}/settings?tab=email`;
    const body = `<p style="margin:0 0 16px;font-size:15px;color:#374151;">Hi ${escapeHtml(params.username)},</p>
    ${copy.paragraphs.map((line) => `<p style="margin:0 0 16px;font-size:15px;color:#374151;">${escapeHtml(line)}</p>`).join("")}
    ${renderBrandButton(copy.cta, settingsUrl)}`;
    const { html, text } = renderBrandedEmail({
      headerHtml: brandHeaderHtml(),
      heading: copy.heading,
      bodyHtml: body,
      bodyText: [`Hi ${params.username},`, ...copy.paragraphs, `${copy.cta}: ${settingsUrl}`],
      footerNote: `${BRAND.name} Platform — automated notification.`,
    });
    return this.send({
      tenantId: params.tenantId,
      to: params.to,
      subject: copy.subject,
      html,
      text,
      senderClass: "platform",
    });
  }

  // ─── N4: low-stock daily digest (platform-sent, tenant-admin-facing) ───────

  /**
   * N4. Always sent via the platform sender — this is an operational alert
   * to the tenant's OWN admins, not tenant-branded customer mail, so it
   * deliberately does NOT resolve tenant SMTP the way `sendInvoice` does.
   * Callers therefore invoke this with no tenant ALS context active
   * (`this.prisma.getTenantId()` returns null inside `send()`), which is
   * what makes it skip straight to whichever platform transport is active —
   * platform SMTP (Google Workspace mailbox, B452) when `SMTP_HOST` is
   * fully configured, else Resend, else logged-only. Fails closed: `send()`
   * never throws, and this method does not add a throwing await on top of
   * it — a caller iterating many tenants/admins must be able to keep going
   * past one bad address.
   */
  async sendLowStockDigest(params: {
    tenantId: string;
    to: string;
    /** The tenant's configured name, or null: an unnamed tenant gets the neutral look, never the platform's. */
    businessName: string | null;
    items: { name: string; sku: string | null; currentStock: number; reorderPoint: number }[];
  }): Promise<EmailSendResult> {
    const { html, text } = this.buildLowStockDigestEmail(params);
    const count = params.items.length;
    return this.send({
      tenantId: params.tenantId,
      to: params.to,
      subject: `Low stock alert — ${count} item${count === 1 ? "" : "s"} below threshold`,
      html,
      text,
    });
  }

  /** W-1489: the daily staff digest of invoices coming due or late. One delivery row per recipient, keyed by the tenant day (the day dedupe). */
  async sendInvoiceDueDigest(params: {
    tenantId: string;
    to: string;
    businessName: string | null;
    /** The tenant-local day (YYYY-MM-DD) this digest is for. */
    day: string;
    rows: DueDigestRow[];
  }): Promise<EmailSendResult> {
    const { html, text } = buildInvoiceDueDigestEmail(params);
    return this.send({
      tenantId: params.tenantId,
      to: params.to,
      subject: dueDigestSubject(params.rows.length),
      html,
      text,
      delivery: {
        tenantId: params.tenantId,
        kind: "INVOICE_DUE_DIGEST",
        entityType: DUE_DIGEST_ENTITY_TYPE,
        entityId: params.day,
      },
    });
  }

  /** A tenant with a large catalogue and a low blanket reorderPoint could have thousands
   * of below-threshold SKUs — 2,000 rows would be ~850 KB of HTML. Cap the rendered table;
   * the subject line (built from the UN-truncated `items.length` in `sendLowStockDigest`)
   * stays truthful about the real total either way. */
  private static readonly MAX_DIGEST_ROWS = 100;

  /**
   * Same 600px shell/header/body/footer markup as `buildInvoiceEmail`
   * ("no new look" — N4 ground rule) with the invoice's item TABLE shape
   * carried over for the product list. Every interpolated value is
   * `escapeHtml`'d — product names are tenant-catalogue-typed strings, not
   * server-controlled.
   */
  private buildLowStockDigestEmail(params: {
    businessName: string | null;
    items: { name: string; sku: string | null; currentStock: number; reorderPoint: number }[];
  }): { html: string; text: string } {
    const shown = params.items.slice(0, EmailService.MAX_DIGEST_ROWS);
    const overflow = params.items.length - shown.length;
    const rows =
      shown
        .map(
          (it) => `
        <tr>
          <td style="padding:8px 12px;border-bottom:1px solid #f0f0f0;font-size:14px;color:#1D2A3D;">${escapeHtml(it.name)}</td>
          <td style="padding:8px 12px;border-bottom:1px solid #f0f0f0;font-size:14px;color:#6b7280;">${it.sku ? escapeHtml(it.sku) : "—"}</td>
          <td style="padding:8px 12px;border-bottom:1px solid #f0f0f0;font-size:14px;color:#dc2626;font-weight:600;text-align:right;">${it.currentStock}</td>
          <td style="padding:8px 12px;border-bottom:1px solid #f0f0f0;font-size:14px;color:#6b7280;text-align:right;">${it.reorderPoint}</td>
        </tr>`,
        )
        .join("") +
      (overflow > 0
        ? `
        <tr>
          <td colspan="4" style="padding:8px 12px;font-size:13px;color:#9ca3af;font-style:italic;">…and ${overflow} more item${overflow === 1 ? "" : "s"}</td>
        </tr>`
        : "");

    const bodyHtml = `
          <p style="margin:0 0 24px;font-size:15px;color:#374151;">
            ${params.items.length} item${params.items.length === 1 ? " is" : "s are"} below its reorder point:
          </p>

          <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:8px;">
            <tr>
              <td style="padding:0 12px 8px;font-size:12px;color:#9ca3af;text-transform:uppercase;letter-spacing:0.5px;">Product</td>
              <td style="padding:0 12px 8px;font-size:12px;color:#9ca3af;text-transform:uppercase;letter-spacing:0.5px;">SKU</td>
              <td style="padding:0 12px 8px;font-size:12px;color:#9ca3af;text-transform:uppercase;letter-spacing:0.5px;text-align:right;">In Stock</td>
              <td style="padding:0 12px 8px;font-size:12px;color:#9ca3af;text-transform:uppercase;letter-spacing:0.5px;text-align:right;">Reorder At</td>
            </tr>
            ${rows}
          </table>

          <p style="margin:24px 0 0;font-size:13px;color:#9ca3af;">
            This is a daily summary — you will not receive another alert for these items until tomorrow.
            You can turn this digest off in your account preferences.
          </p>`;

    const bodyText: string[] = [
      `${params.items.length} item${params.items.length === 1 ? " is" : "s are"} below its reorder point:`,
      shown
        .map(
          (it) =>
            `${it.name} (SKU ${it.sku ?? "—"}) — in stock ${it.currentStock}, reorder at ${it.reorderPoint}`,
        )
        .join("\n") +
        (overflow > 0 ? `\n…and ${overflow} more item${overflow === 1 ? "" : "s"}` : ""),
      "This is a daily summary — you will not receive another alert for these items until tomorrow. You can turn this digest off in your account preferences.",
    ];

    // The sweep runs without a tenant context (SYSTEM scan), so the look comes from the name it
    // passes, not from `tenantLook()`: named tenant -> its look, otherwise neutral.
    const name = params.businessName?.trim();
    return renderEmailLayout({
      look: name ? { kind: "tenant", name } : { kind: "neutral" },
      heading: "Low Stock Alert",
      bodyHtml,
      bodyText,
      footerNote: "You are getting this because low-stock alerts are on for your business.",
    });
  }
}
