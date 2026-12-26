import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import SettingsPage from "./page";

// `?tab=users` mounts only UserManagementTab (AddUserModal + EditUserModal
// are its children) — see the SECTIONS map in app/(dashboard)/settings/page.tsx.
const searchParams = new URLSearchParams("tab=users");
jest.mock("next/navigation", () => ({
  useSearchParams: () => searchParams,
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));

const existingUser = {
  id: "user-1",
  username: "jdoe",
  email: "jdoe@example.com",
  role: "DRIVER",
  status: "ACTIVE",
  createdAt: new Date("2026-01-01").toISOString(),
};

const createOperatorMutateAsync = jest.fn();
const updateUserMutateAsync = jest.fn();
jest.mock("@/lib/api/users", () => ({
  ...jest.requireActual("@/lib/api/users"),
  useUsers: () => ({
    data: { data: [existingUser], meta: { total: 1 } },
    isLoading: false,
  }),
  useCreateOperator: () => ({
    mutateAsync: createOperatorMutateAsync,
    isPending: false,
    error: null,
  }),
  useUpdateUser: () => ({ mutateAsync: updateUserMutateAsync, isPending: false, error: null }),
  useChangeUserStatus: () => ({ mutate: jest.fn(), isPending: false }),
  useResetUserPassword: () => ({
    mutate: (_id: string, opts: { onSuccess: (r: unknown) => void }) => opts.onSuccess(mockReset),
    data: mockReset,
    isPending: false,
  }),
}));

let mockReset: { tempPassword: string; emailSkippedReason?: string };

jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", username: "x", role: "TENANT_ADMIN" } }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn().mockResolvedValue({ data: {} }),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

describe("SettingsPage — User management: Add User", () => {
  beforeEach(() => jest.clearAllMocks());

  it("shows the zod validation message and never calls createOperator on an invalid submit", async () => {
    const user = userEvent.setup();
    renderWithProviders(<SettingsPage />);

    await user.click(await screen.findByRole("button", { name: /^add user$/i }));
    const dialog = within(await screen.findByRole("dialog"));
    await user.click(dialog.getByRole("button", { name: /^create user$/i }));

    expect(await dialog.findByText("Required")).toBeInTheDocument();
    expect(createOperatorMutateAsync).not.toHaveBeenCalled();
  });

  it("creates a user with the minimum valid fields", async () => {
    createOperatorMutateAsync.mockResolvedValue({ tempPassword: "Tmp-Pw-1" });
    const user = userEvent.setup();
    renderWithProviders(<SettingsPage />);

    await user.click(await screen.findByRole("button", { name: /^add user$/i }));
    const dialog = within(await screen.findByRole("dialog"));

    await user.type(dialog.getByLabelText("Full Name"), "New Hire");
    // Username auto-suggests from the name (first initial + full last word,
    // e.g. "jsmith" for "Jane Smith" — see AddDriverModal's identical
    // pattern) as long as the operator hasn't touched the field directly, so
    // leave it alone here rather than fighting the live suggestion.
    await waitFor(() => expect(dialog.getByLabelText("Username")).toHaveValue("nhire"));
    await user.type(dialog.getByLabelText("Email"), "newhire@example.com");
    await user.click(dialog.getByRole("button", { name: /^create user$/i }));

    await waitFor(() => {
      expect(createOperatorMutateAsync).toHaveBeenCalledWith({
        name: "New Hire",
        email: "newhire@example.com",
        username: "nhire",
      });
    });
    expect(await dialog.findByText("Tmp-Pw-1")).toBeInTheDocument();
  });

  // B862 / SA-1171 K2: a driver needs a driver profile, so Add User never creates one. Picking Driver opens the
  // Drivers add form holding what was typed, and createOperator is not called.
  it("opens the Add driver form prefilled when Driver is picked, and never calls createOperator", async () => {
    const user = userEvent.setup();
    renderWithProviders(<SettingsPage />);

    await user.click(await screen.findByRole("button", { name: /^add user$/i }));
    const dialog = within(await screen.findByRole("dialog"));
    await user.type(dialog.getByLabelText("Full Name"), "New Hire");
    await user.type(dialog.getByLabelText("Email"), "newhire@example.com");
    await user.selectOptions(dialog.getByLabelText("Role"), "DRIVER");

    const driverDialog = within(await screen.findByRole("dialog", { name: /add driver/i }));
    await waitFor(() => expect(driverDialog.getByLabelText(/full name/i)).toHaveValue("New Hire"));
    expect(driverDialog.getByLabelText(/^email/i)).toHaveValue("newhire@example.com");
    expect(createOperatorMutateAsync).not.toHaveBeenCalled();
  });

  // B862 review N1: the driver made from this page must show in THIS page's list (query key ["users"]), else the
  // list stays stale for 30 s and a retry answers "Email already in use".
  it("creating the handed-off driver also refreshes the users list", async () => {
    const { apiClient } = jest.requireMock("@/lib/api-client");
    (apiClient.post as jest.Mock).mockResolvedValue({
      data: { driver: { id: "d1" }, tempPassword: "Tmp-Pw-2" },
    });
    const user = userEvent.setup();
    const { queryClient } = renderWithProviders(<SettingsPage />);
    const invalidate = jest.spyOn(queryClient, "invalidateQueries");

    await user.click(await screen.findByRole("button", { name: /^add user$/i }));
    const dialog = within(await screen.findByRole("dialog"));
    await user.type(dialog.getByLabelText("Full Name"), "New Hire");
    await user.type(dialog.getByLabelText("Email"), "newhire@example.com");
    await user.selectOptions(dialog.getByLabelText("Role"), "DRIVER");
    const driverDialog = within(await screen.findByRole("dialog", { name: /add driver/i }));
    await user.click(driverDialog.getByRole("button", { name: /^create driver$/i }));

    await waitFor(() => expect(apiClient.post).toHaveBeenCalledWith("/drivers", expect.anything()));
    await waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith(expect.objectContaining({ queryKey: ["users"] })),
    );
  });

  it("Add User defaults to Operator", async () => {
    const user = userEvent.setup();
    renderWithProviders(<SettingsPage />);
    await user.click(await screen.findByRole("button", { name: /^add user$/i }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByLabelText("Role")).toHaveValue("OPERATOR");
  });
});

describe("SettingsPage — User management: Edit User", () => {
  beforeEach(() => jest.clearAllMocks());

  it("shows the zod validation message and never calls updateUser when the username is too short", async () => {
    const user = userEvent.setup();
    renderWithProviders(<SettingsPage />);

    await user.click(await screen.findByRole("button", { name: /edit user/i }));
    const dialog = within(await screen.findByRole("dialog"));

    const username = dialog.getByLabelText("Username");
    await user.clear(username);
    await user.type(username, "ab");
    await user.click(dialog.getByRole("button", { name: /save changes/i }));

    expect(await dialog.findByText("At least 3 characters")).toBeInTheDocument();
    expect(updateUserMutateAsync).not.toHaveBeenCalled();
  });

  it("saves the edited user", async () => {
    updateUserMutateAsync.mockImplementation((_payload, { onSuccess }) => {
      onSuccess?.();
      return Promise.resolve();
    });
    const user = userEvent.setup();
    renderWithProviders(<SettingsPage />);

    await user.click(await screen.findByRole("button", { name: /edit user/i }));
    const dialog = within(await screen.findByRole("dialog"));

    const email = dialog.getByLabelText("Email");
    await user.clear(email);
    await user.type(email, "jdoe-updated@example.com");
    await user.click(dialog.getByRole("button", { name: /save changes/i }));

    await waitFor(() => {
      expect(updateUserMutateAsync).toHaveBeenCalledWith(
        {
          id: "user-1",
          username: "jdoe",
          email: "jdoe-updated@example.com",
          role: "DRIVER",
        },
        expect.anything(),
      );
    });
  });
});

describe("SettingsPage — User management: phone-width actions column", () => {
  it("pins the actions header and row cells to the right edge with a left shadow", async () => {
    renderWithProviders(<SettingsPage />);
    const edit = await screen.findByRole("button", { name: /edit user/i });
    const bodyCell = edit.closest("td") as HTMLElement;
    const headerCell = screen.getAllByRole("columnheader").at(-1) as HTMLElement;
    for (const cell of [headerCell, bodyCell]) {
      expect(cell).toHaveClass("sticky", "right-0");
      expect(cell.className).toContain("shadow-[-6px_0_6px_-6px_rgba(15,23,42,0.25)]");
    }
  });
});

describe("SettingsPage — User management: phone-width role and status", () => {
  it("shows role and status badges under the username below sm", async () => {
    renderWithProviders(<SettingsPage />);
    const usernameCell = (await screen.findByText("jdoe")).closest("td") as HTMLElement;
    const phoneBadges = usernameCell.querySelector(".sm\\:hidden") as HTMLElement;
    expect(phoneBadges).not.toBeNull();
    expect(within(phoneBadges).getByText("Driver")).toBeInTheDocument();
    expect(within(phoneBadges).getByText(/^active$/i)).toBeInTheDocument();
  });

  it("hides the Role and Status columns below sm", async () => {
    renderWithProviders(<SettingsPage />);
    const usernameCell = (await screen.findByText("jdoe")).closest("td") as HTMLElement;
    const cells = Array.from((usernameCell.closest("tr") as HTMLElement).children);
    const headers = screen.getAllByRole("columnheader");
    for (const i of [2, 3]) {
      expect(headers[i]).toHaveClass("hidden", "sm:table-cell");
      expect(cells[i]).toHaveClass("hidden", "sm:table-cell");
    }
    expect(headers[4]).not.toHaveClass("hidden");
  });
});

describe("SettingsPage — User management: Reset password", () => {
  it.each([
    [undefined, "New temporary password — share with user:"],
    [
      "unconfirmed",
      "Password reset. We didn't email it, because jdoe hasn't confirmed their email. Give them this temporary password.",
    ],
  ])("shows the temporary password (%s)", async (emailSkippedReason, words) => {
    mockReset = { tempPassword: "Tmp-Pw-3", emailSkippedReason };
    const user = userEvent.setup();
    renderWithProviders(<SettingsPage />);
    await user.click((await screen.findAllByRole("button", { name: /^edit/i }))[0]!);
    const dialog = within(await screen.findByRole("dialog"));
    await user.click(dialog.getByRole("button", { name: "Reset password" }));
    expect(dialog.getByText(words)).toBeInTheDocument();
    expect(dialog.getByText("Tmp-Pw-3")).toBeInTheDocument();
  });
});
