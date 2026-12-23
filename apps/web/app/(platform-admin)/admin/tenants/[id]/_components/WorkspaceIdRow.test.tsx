/** W-2916: the Workspace ID row says whether the new ID is free, saves it, and says who was told. */
import * as React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { superAdminClient } from "@/lib/admin-api";
import { WorkspaceIdRow } from "./WorkspaceIdRow";

jest.mock("@/lib/admin-api", () => ({ superAdminClient: { patch: jest.fn() } }));
const patch = superAdminClient.patch as jest.Mock;

const refusal = (code: string, message: string) => ({ response: { data: { code, message } } });

async function open() {
  const onChanged = jest.fn();
  const user = userEvent.setup();
  render(<WorkspaceIdRow tenantId="t1" slug="acme-2" onChanged={onChanged} />);
  await user.click(screen.getByRole("button", { name: "Change" }));
  await user.type(screen.getByLabelText("New Workspace ID"), "Acme");
  return { user, onChanged };
}

beforeEach(() => patch.mockReset());

it("checks the typed ID without writing, then saves and names who was emailed", async () => {
  patch.mockImplementation(async (_url, body) => ({
    data: body.dryRun
      ? { changed: false }
      : { slug: "acme", changed: true, emailedTo: ["j***@a***.example"] },
  }));
  const { user, onChanged } = await open();
  expect(await screen.findByText("acme is free.")).toBeInTheDocument();
  expect(patch).toHaveBeenCalledWith("/platform-admin/tenants/t1/workspace-id", {
    slug: "acme",
    dryRun: true,
  });

  await user.click(screen.getByRole("button", { name: "Save" }));

  expect(patch).toHaveBeenLastCalledWith("/platform-admin/tenants/t1/workspace-id", {
    slug: "acme",
  });
  expect(
    await screen.findByText("Changed to acme. We emailed j•••@a•••.example."),
  ).toBeInTheDocument();
  expect(onChanged).toHaveBeenCalled();
});

it("says to read the ID out when no mail left", async () => {
  patch.mockResolvedValue({ data: { slug: "acme", changed: true, emailedTo: [] } });
  const { user } = await open();
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(
    await screen.findByText("Changed to acme. Tell them: they sign in with acme from now on."),
  ).toBeInTheDocument();
});

it("shows the server's sentence for a refusal and keeps the field open", async () => {
  patch.mockRejectedValue(refusal("WORKSPACE_ID_TAKEN", "Another business uses acme."));
  const { user, onChanged } = await open();
  expect(await screen.findByText("Another business uses acme.")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Save" })).toBeEnabled());
  expect(screen.getByLabelText("New Workspace ID")).toBeInTheDocument();
  expect(onChanged).not.toHaveBeenCalled();
});
