import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import type { AppUser } from "@/lib/api/users";
import { UserRowActions } from "./UserRowActions";

const row = (id: string, status = "ACTIVE") => ({ id, status }) as unknown as AppUser;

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
});
