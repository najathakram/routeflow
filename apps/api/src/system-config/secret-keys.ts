/**
 * Secret-valued SystemConfig keys (security F5-004): encrypted at rest via EncryptionService,
 * mirroring the TenantConfig SMTP/OAuth path. Everything else stays plaintext.
 * Its own module so the audit writer, the boot report and the secret-keys pin read the one list
 * without importing the service.
 */
export const SECRET_KEYS: ReadonlySet<string> = new Set([
  "email.smtpPassword",
  "anthropic.apiKey",
  "zoho.clientSecret",
  "zoho.refreshToken",
]);
