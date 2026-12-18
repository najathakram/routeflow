import { expireImpersonation, getImpersonation, setImpersonation } from "./impersonation";
import { getTenantCookie, setTenantCookie } from "./tenant-cookie";
import { OP_PRESENCE_COOKIE, hasOpPresence, clearOpPresenceCookie } from "./presence-cookies";
import { OP_KEYS } from "./auth-keys";

/**
 * #1544: an expired impersonation token cleared only its localStorage keys. The impersonated tenant's slug cookie stayed,
 * so the operator's own session kept sending that tenant's X-Tenant-Slug, and the operator presence cookie stayed too.
 * Expiry now ends the session exactly as Exit does. Fixtures are placeholders.
 */
beforeEach(() => {
  localStorage.clear();
  clearOpPresenceCookie();
  jest.spyOn(console, "error").mockImplementation(() => undefined); // jsdom: navigation not implemented
});
afterEach(() => jest.restoreAllMocks());

describe("expireImpersonation (#1544)", () => {
  it("clears the tenant cookie, the presence cookie and every impersonation key", () => {
    setImpersonation("tok", "acme", "admin", "11111111-1111-4111-8111-111111111111");
    setTenantCookie("acme");
    expect(hasOpPresence()).toBe(true);

    expireImpersonation();

    expect(getTenantCookie()).toBeNull();
    expect(hasOpPresence()).toBe(false);
    expect(getImpersonation()).toBeNull();
    expect(localStorage.getItem("impersonationSourceTenantId")).toBeNull();
    expect(document.cookie).not.toContain(OP_PRESENCE_COOKIE);
  });

  it("keeps the operator presence cookie when the browser holds an operator session of its own", () => {
    localStorage.setItem(OP_KEYS.accessToken, "op-token");
    setImpersonation("tok", "acme");

    expireImpersonation();

    expect(hasOpPresence()).toBe(true);
    expect(localStorage.getItem(OP_KEYS.accessToken)).toBe("op-token");
  });

  it("navigates once when expiry runs twice (two concurrent 401s)", () => {
    const logged = console.error as jest.Mock;
    setImpersonation("tok", "acme");

    expireImpersonation();
    const afterFirst = logged.mock.calls.length; // jsdom logs "not implemented: navigation" per assign
    expect(afterFirst).toBeGreaterThan(0);
    expireImpersonation();

    expect(logged.mock.calls.length).toBe(afterFirst);
  });

  it("is safe when a second tab already cleared the keys but the tenant cookie is still set", () => {
    setImpersonation("tok", "acme");
    setTenantCookie("acme");
    localStorage.clear(); // the other tab's expiry got there first; cookies are shared, localStorage events are not replayed here

    expect(() => expireImpersonation()).not.toThrow();

    expect(getTenantCookie()).toBeNull();
    expect(getImpersonation()).toBeNull();
  });
});
