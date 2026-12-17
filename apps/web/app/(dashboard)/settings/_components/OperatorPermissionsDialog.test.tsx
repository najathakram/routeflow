import * as React from "react";
import { renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import type { OperatorPermissionsView } from "@routeflow/types";
import { OperatorPermissionsDialog } from "./OperatorPermissionsDialog";

// W-2228 PR c: the Feature access dialog. The server owns which groups are drawn (editable / locked); the dialog draws
// exactly those, sends `drawn` + `granted`, and says fixed copy for every refusal (never the server message).

const mockGet = jest.fn();
const mockPut = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (...a: unknown[]) => mockGet(...a),
    put: (...a: unknown[]) => mockPut(...a),
  },
}));

const view = (over: Partial<OperatorPermissionsView> = {}): OperatorPermissionsView => ({
  groups: ["ORDERS", "DISPATCH", "CUSTOMERS", "COUNTER"],
  version: 3,
  mode: "shadow",
  editable: ["DISPATCH", "CUSTOMERS", "BAD_DEBT"],
  locked: ["ORDERS"],
  enforcedNow: [
    { group: "DISPATCH", actions: ["Dispatch a route"] },
    { group: "ORDERS", actions: ["Create an order"] },
  ],
  ...over,
});

const refusal = (status: number, code?: string) => ({
  response: { status, data: { code, message: "RAW SERVER TEXT" } },
});

const onClose = jest.fn();
const USER = { id: "u1", username: "acme-op" };

async function open(v = view()) {
  mockGet.mockResolvedValue({ data: v });
  renderWithProviders(<OperatorPermissionsDialog user={USER} onClose={onClose} />);
  await screen.findByRole("switch", { name: "Dispatch & delivery" });
}
const save = () => screen.getByRole("button", { name: "Save" });
const sw = (name: string) => screen.getByRole("switch", { name });

beforeEach(() => {
  mockGet.mockReset();
  mockPut.mockReset();
  onClose.mockReset();
});

describe("OperatorPermissionsDialog", () => {
  it("titles the dialog with the person's name", async () => {
    await open();
    expect(screen.getByText("Feature access for acme-op")).toBeTruthy();
  });

  it("draws switches from the server lists", async () => {
    await open();
    // editable -> a switch, ON when held, OFF when not
    expect(sw("Dispatch & delivery").getAttribute("aria-checked")).toBe("true");
    expect(sw("Customers & buyer portal").getAttribute("aria-checked")).toBe("true");
    expect(sw("Write off bad debts").getAttribute("aria-checked")).toBe("false");
    // locked -> a fixed row, no switch
    expect(screen.getByText("Selling & orders")).toBeTruthy();
    expect(screen.queryByRole("switch", { name: "Selling & orders" })).toBeNull();
    expect(screen.getByText("Always on for now.")).toBeTruthy();
    // neither list (Counter, held but not drawn) -> absent
    expect(screen.queryByText("Counter")).toBeNull();
    expect(screen.queryByText("Catalog & inventory")).toBeNull();
    expect(screen.getAllByRole("switch")).toHaveLength(3);
  });

  it("Save is disabled until a switch changes", async () => {
    const user = userEvent.setup();
    await open();
    expect((save() as HTMLButtonElement).disabled).toBe(true);
    await user.click(sw("Write off bad debts"));
    expect((save() as HTMLButtonElement).disabled).toBe(false);
    await user.click(sw("Write off bad debts"));
    expect((save() as HTMLButtonElement).disabled).toBe(true);
  });

  it("the summary line names what will change", async () => {
    const user = userEvent.setup();
    await open();
    await user.click(sw("Dispatch & delivery"));
    await user.click(sw("Customers & buyer portal"));
    await user.click(sw("Write off bad debts"));
    expect(
      screen.getByText("Turning off: Dispatch & delivery, Customers & buyer portal"),
    ).toBeTruthy();
    expect(screen.getByText("Turning on: Write off bad debts")).toBeTruthy();
  });

  it("Save sends drawn and granted", async () => {
    const user = userEvent.setup();
    await open();
    mockPut.mockResolvedValue({ data: view({ version: 4 }) });
    await user.click(sw("Dispatch & delivery"));
    await user.click(sw("Write off bad debts"));
    await user.click(save());
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
    expect(mockPut).toHaveBeenCalledWith("/users/u1/permissions", {
      drawn: ["DISPATCH", "CUSTOMERS", "BAD_DEBT", "ORDERS"],
      granted: ["CUSTOMERS", "BAD_DEBT", "ORDERS"],
      expectedVersion: 3,
    });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it("the notes follow mode and enforcedNow", async () => {
    await open();
    expect(
      screen.getByText(
        "Turning a group off is recorded now. It takes full effect when access control is switched on for your business.",
      ),
    ).toBeTruthy();
    const dispatch = screen.getByTestId("permission-row-DISPATCH");
    expect(within(dispatch).getByText("Already stops today:")).toBeTruthy();
    expect(within(dispatch).getByText("Dispatch a route")).toBeTruthy();
    const customers = screen.getByTestId("permission-row-CUSTOMERS");
    expect(
      within(customers).getByText("Recorded now. Applies when access control is switched on."),
    ).toBeTruthy();
    expect(within(customers).queryByText("Already stops today:")).toBeNull();
    // a locked group is never offered the list, even when the server lists it
    const orders = screen.getByTestId("permission-row-ORDERS");
    expect(within(orders).queryByText("Already stops today:")).toBeNull();
    expect(within(orders).queryByText("Create an order")).toBeNull();
  });

  it("live mode says changes take effect right away and drops the recorded-now note", async () => {
    await open(view({ mode: "live" }));
    expect(screen.getByText("Changes take effect right away.")).toBeTruthy();
    expect(screen.queryByText(/Recorded now/)).toBeNull();
    expect(screen.queryByText(/recorded now/)).toBeNull();
    expect(
      within(screen.getByTestId("permission-row-DISPATCH")).getByText("Already stops today:"),
    ).toBeTruthy();
  });

  it("a version conflict replays only this admin's changes, with no second PUT", async () => {
    const user = userEvent.setup();
    await open();
    await user.click(sw("Dispatch & delivery")); // admin: DISPATCH off
    mockPut.mockRejectedValue(refusal(409, "PERMISSIONS_VERSION_CONFLICT"));
    // someone else switched CUSTOMERS off and BAD_DEBT on, and Dispatch is still held
    mockGet.mockResolvedValue({
      data: view({ version: 4, groups: ["ORDERS", "DISPATCH", "BAD_DEBT"] }),
    });
    await user.click(save());
    expect(
      await screen.findByText(
        "Someone else changed this person's access. Your changes are still here. Check them and save again.",
      ),
    ).toBeTruthy();
    expect(mockPut).toHaveBeenCalledTimes(1);
    expect(sw("Dispatch & delivery").getAttribute("aria-checked")).toBe("false"); // replayed
    expect(sw("Customers & buyer portal").getAttribute("aria-checked")).toBe("false"); // theirs, kept
    expect(sw("Write off bad debts").getAttribute("aria-checked")).toBe("true"); // theirs, kept
    expect(screen.queryByText(/RAW SERVER TEXT/)).toBeNull();
    // the retry carries the NEW version, and only on the admin's click
    mockPut.mockResolvedValue({ data: view({ version: 5 }) });
    await user.click(save());
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(2));
    expect(mockPut.mock.calls[1][1]).toEqual({
      drawn: ["DISPATCH", "CUSTOMERS", "BAD_DEBT", "ORDERS"],
      granted: ["BAD_DEBT", "ORDERS"],
      expectedVersion: 4,
    });
  });

  it("a conflict drops a changed group that is no longer editable", async () => {
    const user = userEvent.setup();
    await open();
    await user.click(sw("Dispatch & delivery"));
    mockPut.mockRejectedValue(refusal(409, "PERMISSIONS_VERSION_CONFLICT"));
    mockGet.mockResolvedValue({
      data: view({ version: 4, editable: ["CUSTOMERS", "BAD_DEBT"] }),
    });
    await user.click(save());
    await screen.findByText(/Someone else changed this person's access/);
    expect(screen.queryByRole("switch", { name: "Dispatch & delivery" })).toBeNull();
    expect((save() as HTMLButtonElement).disabled).toBe(true);
  });

  it("a target that is no longer an operator closes the dialog", async () => {
    const user = userEvent.setup();
    await open();
    await user.click(sw("Dispatch & delivery"));
    mockPut.mockRejectedValue(refusal(400, "PERMISSIONS_TARGET_NOT_OPERATOR"));
    await user.click(save());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(
      await screen.findByText(
        "This person is no longer an operator, so there are no feature switches to set.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/RAW SERVER TEXT/)).toBeNull();
  });

  it("404 closes with the not-on-team line", async () => {
    const user = userEvent.setup();
    await open();
    await user.click(sw("Dispatch & delivery"));
    mockPut.mockRejectedValue(refusal(404));
    await user.click(save());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(await screen.findByText("This person is no longer on your team.")).toBeTruthy();
  });

  it("granted-not-drawn shows the reload line", async () => {
    const user = userEvent.setup();
    await open();
    await user.click(sw("Dispatch & delivery"));
    mockPut.mockRejectedValue(refusal(400, "PERMISSIONS_GRANTED_NOT_DRAWN"));
    await user.click(save());
    expect(await screen.findByText("Reload the page and try again.")).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("an unknown error keeps the picks", async () => {
    const user = userEvent.setup();
    await open();
    await user.click(sw("Dispatch & delivery"));
    mockPut.mockRejectedValue(refusal(500, "SOMETHING_ELSE"));
    await user.click(save());
    expect(await screen.findByText("Couldn't save. Try again.")).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    expect(sw("Dispatch & delivery").getAttribute("aria-checked")).toBe("false");
    expect((save() as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText(/RAW SERVER TEXT/)).toBeNull();
  });
});
