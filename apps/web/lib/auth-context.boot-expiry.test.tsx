import { renderWithProviders } from "@/test-utils/render";
import { getImpersonation, setImpersonation } from "./impersonation";
import { getTenantCookie, setTenantCookie } from "./tenant-cookie";

/**
 * W-2271 fix r1: a hard load with an already-expired impersonation token never runs the request interceptor, so the page
 * used to fall through to /login with the impersonation keys and the tenant cookie still set. The auth provider now ends
 * the impersonation through expireImpersonation() first (which owns the redirect to /admin/tenants).
 */
function expiredToken(): string {
  const seg = (o: object) => btoa(JSON.stringify(o)).replace(/=+$/, "");
  return `${seg({ alg: "none" })}.${seg({ exp: Math.floor(Date.now() / 1000) - 60 })}.sig`;
}

describe("boot with an expired impersonation token", () => {
  beforeEach(() => {
    localStorage.clear();
    jest.spyOn(console, "error").mockImplementation(() => undefined); // jsdom: navigation not implemented
  });
  afterEach(() => {
    window.history.pushState({}, "", "/");
    jest.restoreAllMocks();
  });

  it("on an operator page ends the impersonation: keys and tenant cookie cleared, one navigation", () => {
    window.history.pushState({}, "", "/dashboard");
    setImpersonation(expiredToken(), "acme");
    setTenantCookie("acme");
    const logged = console.error as jest.Mock;
    const before = logged.mock.calls.length;

    renderWithProviders(<div />);

    expect(getImpersonation()).toBeNull();
    expect(getTenantCookie()).toBeNull();
    expect(logged.mock.calls.length - before).toBe(1);
  });

  it("on a section outside the middleware buyer-guard list (/dispatch) ends it the same way", () => {
    window.history.pushState({}, "", "/dispatch");
    setImpersonation(expiredToken(), "acme");
    setTenantCookie("acme");
    const logged = console.error as jest.Mock;
    const before = logged.mock.calls.length;

    renderWithProviders(<div />);

    expect(getImpersonation()).toBeNull();
    expect(getTenantCookie()).toBeNull();
    expect(logged.mock.calls.length - before).toBe(1);
  });

  it("on the sign-in page leaves the keys alone and does not navigate", () => {
    window.history.pushState({}, "", "/login");
    setImpersonation(expiredToken(), "acme");
    const logged = console.error as jest.Mock;
    const before = logged.mock.calls.length;

    renderWithProviders(<div />);

    expect(getImpersonation()).not.toBeNull();
    expect(logged.mock.calls.length - before).toBe(0);
  });
});
