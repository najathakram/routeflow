import { adminLoginUrl, safeAdminReturnPath } from "./admin-return-path";

describe("safeAdminReturnPath", () => {
  it.each([
    ["/admin/tenants/t-1", "/admin/tenants/t-1"],
    ["/admin/tenants/t-1?tab=setup", "/admin/tenants/t-1?tab=setup"],
    ["/admin/dashboard", "/admin/dashboard"],
    ["/admin/tenants/t-1?tab=setup&q=a.b", "/admin/tenants/t-1?tab=setup&q=a.b"],
    ["/admin/tenants/t-1/file.name", "/admin/tenants/t-1/file.name"],
  ])("accepts the same-site admin path %s", (raw, out) => {
    expect(safeAdminReturnPath(raw)).toBe(out);
  });

  it.each([
    ["a protocol-relative URL", "//other.example/admin/x"],
    ["a backslash", "/admin/\\other.example"],
    ["a leading backslash pair", "/\\other.example"],
    ["an absolute URL", "https://other.example/admin/x"],
    ["a scheme-less host", "other.example/admin/x"],
    ["a path outside /admin/", "/login"],
    ["the bare /admin", "/admin"],
    ["an encoded double slash", "/admin/%2F%2Fother.example"],
    ["an encoded leading double slash", "%2F%2Fother.example"],
    ["an encoded backslash", "/admin/%5Cother.example"],
    ["a double-encoded backslash", "/admin/%255Cother.example"],
    ["an encoded absolute URL", "https%3A%2F%2Fother.example"],
    ["a control character", "/admin/x\n"],
    ["a dot-dot segment", "/admin/../login"],
    ["an encoded dot-dot segment", "/admin/%2e%2e/login"],
    ["a mixed-case encoded dot-dot", "/admin/%2E%2e/login"],
    ["a single-dot segment", "/admin/./tenants"],
    ["a dot-dot before a query", "/admin/..?x=1"],
    ["a dot-dot before a fragment", "/admin/..#x"],
    ["a dot-dot with an encoded slash", "/admin/..%2flogin"],
    ["a double-encoded dot-dot", "/admin/%252e%252e/login"],
    ["a trailing dot-dot", "/admin/tenants/.."],
    ["an empty value", ""],
  ])("rejects %s", (_name, raw) => {
    expect(safeAdminReturnPath(raw)).toBeNull();
  });

  it("rejects a missing value", () => {
    expect(safeAdminReturnPath(null)).toBeNull();
    expect(safeAdminReturnPath(undefined)).toBeNull();
  });
});

describe("adminLoginUrl", () => {
  it("carries a safe current path", () => {
    expect(adminLoginUrl("/admin/tenants/t-1?tab=setup")).toBe(
      "/admin-login?next=%2Fadmin%2Ftenants%2Ft-1%3Ftab%3Dsetup",
    );
  });

  it("sends a path it would not accept to the plain login page", () => {
    expect(adminLoginUrl("//other.example")).toBe("/admin-login");
    expect(adminLoginUrl("/login")).toBe("/admin-login");
  });
});
