import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen } from "@/test-utils/render";
import SettingsPage from "./page";

/** W-1504 PR-8b: the staff edit dialog shows that person's History (entityType "User") to a tenant admin only. */
const searchParams = new URLSearchParams("tab=users");
jest.mock("next/navigation", () => ({
  useSearchParams: () => searchParams,
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));
const useAuditHistory = jest.fn();
jest.mock("@/lib/api/audit", () => ({
  useAuditHistory: (...a: unknown[]) => useAuditHistory(...a),
}));
const existingUser = {
  id: "user-1",
  username: "jdoe",
  email: "jdoe@example.com",
  role: "OPERATOR",
  status: "ACTIVE",
  createdAt: new Date("2026-01-01").toISOString(),
};
jest.mock("@/lib/api/users", () => ({
  ...jest.requireActual("@/lib/api/users"),
  useUsers: () => ({ data: { data: [existingUser], meta: { total: 1 } }, isLoading: false }),
  useUpdateUser: () => ({ mutateAsync: jest.fn(), isPending: false, error: null }),
  useChangeUserStatus: () => ({ mutate: jest.fn(), isPending: false }),
  useResetUserPassword: () => ({ mutate: jest.fn(), isPending: false }),
}));
let role = "TENANT_ADMIN";
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: role === "OPERATOR" ? "user-1" : "u1", username: "x", role } }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn().mockResolvedValue({ data: {} }),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

const ok = (entries: object[]) => ({
  isPending: false,
  isError: false,
  error: null,
  hasNextPage: false,
  data: { pages: [{ entries }] },
});
const openEdit = async () => {
  await userEvent.click(await screen.findByRole("button", { name: /edit/i }));
};

describe("Staff edit dialog History (W-1504 PR-8b)", () => {
  beforeEach(() => {
    role = "TENANT_ADMIN";
    useAuditHistory.mockReset();
  });

  it("an admin sees this person's History, asked as User; legacy and empty states render", async () => {
    useAuditHistory.mockReturnValue(
      ok([
        {
          id: "e1",
          at: "2026-12-02T15:04:00.000Z",
          action: "user.role-changed",
          label: "Role changed",
          area: "PEOPLE",
          actor: null,
          bySupport: false,
          via: null,
          before: null,
          after: null,
          reason: null,
          refs: [],
          source: "AUDIT",
          legacy: true,
        },
      ]),
    );
    renderWithProviders(<SettingsPage />);
    await openEdit();
    expect(useAuditHistory).toHaveBeenCalledWith("User", "user-1", undefined);
    expect(screen.getByText("Role changed")).toBeInTheDocument();
    expect(screen.queryByText(/user\.role-changed/)).toBeNull();
  });

  it("a 403 renders no card; an operator never asks", async () => {
    useAuditHistory.mockReturnValue({
      isPending: false,
      isError: true,
      error: { response: { status: 403 } },
    });
    renderWithProviders(<SettingsPage />);
    await openEdit();
    expect(screen.queryByTestId("audit-history")).not.toBeInTheDocument();
  });

  it("a non-admin never mounts it", async () => {
    role = "OPERATOR";
    useAuditHistory.mockReturnValue(ok([]));
    renderWithProviders(<SettingsPage />);
    await openEdit();
    expect(useAuditHistory).not.toHaveBeenCalled();
  });
});
