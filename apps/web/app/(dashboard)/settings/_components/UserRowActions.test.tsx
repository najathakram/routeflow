import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import type { AppUser } from "@/lib/api/users";
import { UserRowActions } from "./UserRowActions";

// The dialog has its own test; here it is only a marker that the open state is owned by the cell.
jest.mock("./OperatorPermissionsDialog", () => ({
  OperatorPermissionsDialog: ({ user }: { user: { username: string } }) => (
    <div data-testid="feature-dialog">{user.username}</div>
  ),
}));

// The cached auth state (survives an expired token); the stored-token path is mocked to null to prove it is not used.
const mockSlug = jest.fn<string | null, []>(() => "acme");
const mockRole = jest.fn<string, []>(() => "TENANT_ADMIN");
jest.mock("@/lib/auth-context", () => ({
  useAuth: () => ({ user: { id: "me", role: mockRole(), tenantSlug: mockSlug() } }),
}));
jest.mock("@/lib/auth", () => ({ getSessionTenantSlug: () => null, getStoredUser: () => null }));

const row = (id: string, status = "ACTIVE", role = "DRIVER") =>
  ({ id, status, role, username: `${id}-name` }) as unknown as AppUser;

function renderCell(opts: {
  user: AppUser;
  viewerId?: string;
  isAdmin: boolean;
  statusPending?: boolean;
}) {
  const onEdit = jest.fn();
  const onToggleStatus = jest.fn();
  render(
    <table>
      <tbody>
        <tr>
          <UserRowActions
            user={opts.user}
            viewerId={opts.viewerId ?? "me"}
            isAdmin={opts.isAdmin}
            statusPending={opts.statusPending ?? false}
            onEdit={onEdit}
            onToggleStatus={onToggleStatus}
          />
        </tr>
      </tbody>
    </table>,
  );
  return { onEdit, onToggleStatus };
}

describe("UserRowActions parity", () => {
  beforeEach(() => {
    mockSlug.mockReturnValue("acme");
    mockRole.mockReturnValue("TENANT_ADMIN");
  });

  it("a tenant admin keeps Feature access when the stored token has expired", () => {
    renderCell({ user: row("op", "ACTIVE", "OPERATOR"), isAdmin: true });
    const button = screen.getByRole("button", { name: "Feature access for op-name" });
    expect(button).toHaveTextContent("Access");
  });

  it("a super admin with no business chosen sees no Feature access", () => {
    mockRole.mockReturnValue("SUPER_ADMIN");
    mockSlug.mockReturnValue(null);
    renderCell({ user: row("op", "ACTIVE", "OPERATOR"), isAdmin: true });
    expect(screen.queryByRole("button", { name: /Feature access/ })).toBeNull();
  });

  it("a super admin with a business chosen sees Feature access", () => {
    mockSlug.mockReturnValue("acme");
    renderCell({ user: row("op", "ACTIVE", "OPERATOR"), isAdmin: true });
    expect(screen.getByRole("button", { name: "Feature access for op-name" })).toBeTruthy();
  });

  it("shows Edit on your own row for a non-admin, with no Deactivate", () => {
    const { onEdit } = renderCell({ user: row("me"), isAdmin: false });
    fireEvent.click(screen.getByTitle("Edit user"));
    expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ id: "me" }));
    expect(screen.queryByTitle("Deactivate")).toBeNull();
  });

  it("hides Edit and Deactivate on another row for a non-admin", () => {
    renderCell({ user: row("other"), isAdmin: false });
    expect(screen.queryByTitle("Edit user")).toBeNull();
    expect(screen.queryByTitle("Deactivate")).toBeNull();
  });

  it("shows Edit on any row for an admin", () => {
    renderCell({ user: row("other"), isAdmin: true });
    expect(screen.getByTitle("Edit user")).toBeTruthy();
  });

  it("never shows Activate or Deactivate on your own row, even for an admin", () => {
    renderCell({ user: row("me"), isAdmin: true });
    expect(screen.getByTitle("Edit user")).toBeTruthy();
    expect(screen.queryByTitle("Deactivate")).toBeNull();
    expect(screen.queryByTitle("Activate")).toBeNull();
  });

  it("shows Deactivate for an active row and Activate for an inactive row, calling the handler", () => {
    const active = renderCell({ user: row("other"), isAdmin: true });
    fireEvent.click(screen.getByTitle("Deactivate"));
    expect(active.onToggleStatus).toHaveBeenCalledWith(expect.objectContaining({ id: "other" }));
    document.body.innerHTML = "";
    const inactive = renderCell({ user: row("other", "INACTIVE"), isAdmin: true });
    fireEvent.click(screen.getByTitle("Activate"));
    expect(inactive.onToggleStatus).toHaveBeenCalledTimes(1);
  });

  it("disables the status button while a change is pending", () => {
    renderCell({ user: row("other"), isAdmin: true, statusPending: true });
    expect((screen.getByTitle("Deactivate") as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows Feature access only on operator rows for an account admin", () => {
    renderCell({ user: row("op", "ACTIVE", "OPERATOR"), isAdmin: true });
    expect(screen.getByRole("button", { name: "Feature access for op-name" })).toBeTruthy();
    document.body.innerHTML = "";
    renderCell({ user: row("op", "ACTIVE", "OPERATOR"), isAdmin: false });
    expect(screen.queryByRole("button", { name: /Feature access/ })).toBeNull();
    document.body.innerHTML = "";
    renderCell({ user: row("drv", "ACTIVE", "DRIVER"), isAdmin: true });
    expect(screen.queryByRole("button", { name: /Feature access/ })).toBeNull();
  });

  it("opens the dialog from the cell without page state", () => {
    renderCell({ user: row("op", "ACTIVE", "OPERATOR"), isAdmin: true });
    expect(screen.queryByTestId("feature-dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Feature access for op-name" }));
    expect(screen.getByTestId("feature-dialog").textContent).toBe("op-name");
  });

  it("shows the full-access caption on admin rows, with no Feature access button", () => {
    renderCell({ user: row("adm", "ACTIVE", "TENANT_ADMIN"), isAdmin: true });
    expect(screen.getByText("Admins always have full access.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Feature access/ })).toBeNull();
    document.body.innerHTML = "";
    renderCell({ user: row("adm", "ACTIVE", "TENANT_ADMIN"), isAdmin: false });
    expect(screen.queryByText("Admins always have full access.")).toBeNull();
  });

  it("keeps Edit and Activate/Deactivate working beside Feature access", () => {
    const { onEdit, onToggleStatus } = renderCell({
      user: row("op", "ACTIVE", "OPERATOR"),
      isAdmin: true,
    });
    fireEvent.click(screen.getByTitle("Edit user"));
    fireEvent.click(screen.getByTitle("Deactivate"));
    expect(onEdit).toHaveBeenCalledTimes(1);
    expect(onToggleStatus).toHaveBeenCalledTimes(1);
  });

  it("gives every icon button an aria-label", () => {
    renderCell({ user: row("op", "ACTIVE", "OPERATOR"), isAdmin: true });
    expect(screen.getByRole("button", { name: "Edit user" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Deactivate op-name" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Feature access for op-name" })).toBeTruthy();
    document.body.innerHTML = "";
    renderCell({ user: row("op", "INACTIVE", "OPERATOR"), isAdmin: true });
    expect(screen.getByRole("button", { name: "Activate op-name" })).toBeTruthy();
  });
});
