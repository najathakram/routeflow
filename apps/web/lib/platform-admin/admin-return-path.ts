/**
 * The path a platform administrator returns to after signing in again. Only a same-site path under `/admin/` is
 * accepted, checked as written and after each decoding, so an encoded `//`, backslash or absolute URL is refused too.
 */
const MAX_DECODES = 3;

/** A `.` or `..` segment before any `?` or `#`, or in the query/fragment, where an encoded slash can hide one. */
function hasDotSegment(value: string): boolean {
  return value.split(/[/?#]/).some((seg) => seg === "." || seg === "..");
}

export function safeAdminReturnPath(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let value = raw;
  for (let i = 0; i <= MAX_DECODES; i++) {
    if (/[\u0000-\u001f\u007f\\]/.test(value)) return null;
    if (value.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(value)) return null;
    if (value.includes("//")) return null;
    if (hasDotSegment(value)) return null;
    let next: string;
    try {
      next = decodeURIComponent(value);
    } catch {
      return null;
    }
    if (next === value) break;
    value = next;
  }
  return raw.startsWith("/admin/") ? raw : null;
}

/** `/admin-login` carrying the page to come back to, when that page is one `safeAdminReturnPath` accepts. */
export function adminLoginUrl(currentPath: string): string {
  const safe = safeAdminReturnPath(currentPath);
  return safe ? `/admin-login?next=${encodeURIComponent(safe)}` : "/admin-login";
}
