import * as React from "react";
import { render, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import type { OperatorPermissionsView, StaffAccess } from "@routeflow/types";
import { STAFF_ACCESS_COPY } from "@/lib/staff-access";
import { markReadOnlyToasted, readOnlyRefusalCopy } from "@/lib/read-only-refusal";
import { OperatorPermissionsDialog } from "./OperatorPermissionsDialog";
import { StaffAccessBadge } from "./StaffAccessChoice";

// W-2228 PR c: the Feature access dialog. The server owns which groups are drawn (editable / locked); the dialog draws
// exactly those, sends `drawn` + `granted`, and says fixed copy for every refusal (never the server message).

const mockGet = jest.fn();
const mockPut = jest.fn();
// W-2235: the add-on read (`/tenants/me/features`) has its own mock, so `mockGet` still counts only permission reads.
const mockFeatures = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string, ...a: unknown[]) =>
      url === "/tenants/me/features" ? mockFeatures() : mockGet(url, ...a),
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
const foldedSwitch = (name: string) => screen.getByRole("switch", { name, hidden: true });

beforeEach(() => {
  mockGet.mockReset();
  mockPut.mockReset();
  onClose.mockReset();
  mockFeatures.mockReset();
  mockFeatures.mockResolvedValue({ data: {} });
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

  it("draws Counter right after Selling & orders", async () => {
    await open(
      view({
        groups: ["ORDERS", "COUNTER"],
        editable: ["ORDERS", "DISPATCH", "CUSTOMERS", "BAD_DEBT", "COUNTER"],
        locked: [],
      }),
    );
    const names = screen.getAllByRole("switch").map((el) => el.getAttribute("aria-label"));
    expect(names.slice(0, 2)).toEqual(["Selling & orders", "Counter"]);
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
    expect(within(customers).queryByText(/recorded now/i)).toBeNull();
    expect(screen.getAllByText(/recorded now/i)).toHaveLength(1);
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

  it("a read-only refusal shows the house read-only line, not the generic one", async () => {
    const user = userEvent.setup();
    await open();
    await user.click(sw("Dispatch & delivery"));
    mockPut.mockRejectedValue(refusal(403, "READ_ONLY"));
    await user.click(save());
    expect(await screen.findByText(readOnlyRefusalCopy())).toBeTruthy();
    expect(screen.queryByText("Couldn't save. Try again.")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("the notice sits in the footer beside Save, in view on a phone", async () => {
    const user = userEvent.setup();
    await open();
    await user.click(sw("Dispatch & delivery"));
    mockPut.mockRejectedValue(refusal(500, "SOMETHING_ELSE"));
    await user.click(save());
    const alert = await screen.findByRole("alert");
    const footer = save().closest(".border-t") as HTMLElement;
    expect(footer).toBeTruthy();
    expect(footer.contains(alert)).toBe(true);
  });

  it("a switch is described by its group text and what it already stops", async () => {
    await open();
    const describedBy = (name: string) =>
      (sw(name).getAttribute("aria-describedby") ?? "")
        .split(" ")
        .map((id) => document.getElementById(id)?.textContent ?? "")
        .join(" ");
    const dispatch = describedBy("Dispatch & delivery");
    expect(dispatch).toContain("Routes, route runs, drivers, trips and delivery planning.");
    expect(dispatch).toContain("Already stops today:");
    expect(dispatch).toContain("Dispatch a route");
    const customers = describedBy("Customers & buyer portal");
    expect(customers.length).toBeGreaterThan(0);
    expect(customers).not.toContain("Already stops today:");
  });

  it("an undone toggle is not replayed after a conflict: the fresh stored value stands", async () => {
    const user = userEvent.setup();
    await open();
    await user.click(sw("Dispatch & delivery")); // off
    await user.click(sw("Dispatch & delivery")); // back on: no longer a change
    await user.click(sw("Write off bad debts")); // the one real change
    mockPut.mockRejectedValue(refusal(409, "PERMISSIONS_VERSION_CONFLICT"));
    // another admin switched Dispatch off meanwhile
    mockGet.mockResolvedValue({ data: view({ version: 4, groups: ["ORDERS", "CUSTOMERS"] }) });
    await user.click(save());
    await screen.findByText(/Someone else changed this person's access/);
    expect(sw("Dispatch & delivery").getAttribute("aria-checked")).toBe("false"); // fresh stands
    expect(sw("Write off bad debts").getAttribute("aria-checked")).toBe("true"); // replayed
  });

  it.each([
    ["404", refusal(404)],
    ["not-an-operator", refusal(400, "PERMISSIONS_TARGET_NOT_OPERATOR")],
  ])("a save refused with %s refreshes the users list", async (_n, err) => {
    const user = userEvent.setup();
    mockGet.mockResolvedValue({ data: view() });
    const r = renderWithProviders(<OperatorPermissionsDialog user={USER} onClose={onClose} />);
    const spy = jest.spyOn(r.queryClient, "invalidateQueries");
    await screen.findByRole("switch", { name: "Dispatch & delivery" });
    await user.click(sw("Dispatch & delivery"));
    mockPut.mockRejectedValue(err);
    await user.click(save());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(spy).toHaveBeenCalledWith({ queryKey: ["users"] });
  });

  it.each([
    ["404", refusal(404), "This person is no longer on your team."],
    [
      "not-an-operator",
      refusal(400, "PERMISSIONS_TARGET_NOT_OPERATOR"),
      "This person is no longer an operator, so there are no feature switches to set.",
    ],
  ])("the first load refused with %s closes with its line", async (_n, err, line) => {
    mockGet.mockRejectedValue(err);
    const r = renderWithProviders(<OperatorPermissionsDialog user={USER} onClose={onClose} />);
    const spy = jest.spyOn(r.queryClient, "invalidateQueries");
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(await screen.findByText(line)).toBeTruthy();
    expect(spy).toHaveBeenCalledWith({ queryKey: ["users"] });
  });

  it("a failed load offers Try again, which reads again and draws the switches", async () => {
    const user = userEvent.setup();
    mockGet.mockRejectedValueOnce(refusal(500, "SOMETHING_ELSE"));
    renderWithProviders(<OperatorPermissionsDialog user={USER} onClose={onClose} />);
    expect(await screen.findByText("Couldn't load feature access. Try again.")).toBeTruthy();
    mockGet.mockResolvedValue({ data: view() });
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("switch", { name: "Dispatch & delivery" })).toBeTruthy();
    expect(mockGet).toHaveBeenCalledTimes(2);
  });

  it("while Try again reloads, the button is gone and Loading shows (no double click)", async () => {
    const user = userEvent.setup();
    mockGet.mockRejectedValueOnce(refusal(500, "SOMETHING_ELSE"));
    renderWithProviders(<OperatorPermissionsDialog user={USER} onClose={onClose} />);
    await screen.findByText("Couldn't load feature access. Try again.");
    mockGet.mockReturnValue(new Promise(() => {}));
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("a refusal the app-wide handler already toasted shows no line and keeps the picks", async () => {
    const user = userEvent.setup();
    await open();
    await user.click(sw("Dispatch & delivery"));
    const err = refusal(403, "READ_ONLY");
    markReadOnlyToasted(err);
    mockPut.mockRejectedValue(err);
    await user.click(save());
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
    await waitFor(() => expect((save() as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Couldn't save. Try again.")).toBeNull();
    expect(sw("Dispatch & delivery").getAttribute("aria-checked")).toBe("false");
    expect(onClose).not.toHaveBeenCalled();
  });

  // W-2235: a group the business has no add-on for is not drawn; its stored state is never sent.
  const FLEET_OFF = {
    capabilities: {
      fulfilment: {
        methods: ["SHIP"],
        staffDefault: "SHIP",
        staffOpensAs: "order",
        portalMethods: [],
        portalDefault: null,
        counter: "off",
        fleet: false,
        consistent: true,
      },
    },
  };
  const openFleetOff = async (v = view()) => {
    mockFeatures.mockResolvedValue({ data: FLEET_OFF });
    mockGet.mockResolvedValue({ data: v });
    renderWithProviders(<OperatorPermissionsDialog user={USER} onClose={onClose} />);
    await screen.findByRole("switch", { name: "Customers & buyer portal" });
  };

  it("fleet add-on off: the Dispatch group is not drawn", async () => {
    await openFleetOff();
    expect(screen.queryByRole("switch", { name: "Dispatch & delivery" })).toBeNull();
    expect(screen.queryByTestId("permission-row-DISPATCH")).toBeNull();
    // every other control stays
    expect(sw("Customers & buyer portal")).toBeTruthy();
    expect(sw("Write off bad debts")).toBeTruthy();
    expect(screen.getByTestId("permission-row-ORDERS")).toBeTruthy();
    expect(screen.getAllByRole("switch")).toHaveLength(2);
  });

  it.each([true, false])(
    "a save with a hidden group (stored %s) sends no change for it",
    async (stored) => {
      const user = userEvent.setup();
      await openFleetOff(
        view({
          groups: stored ? ["ORDERS", "DISPATCH", "CUSTOMERS"] : ["ORDERS", "CUSTOMERS"],
        }),
      );
      mockPut.mockResolvedValue({ data: view({ version: 4 }) });
      await user.click(sw("Write off bad debts"));
      await user.click(save());
      await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
      const body = mockPut.mock.calls[0]![1] as { drawn: string[]; granted: string[] };
      expect(body.drawn).not.toContain("DISPATCH");
      expect(body.granted).not.toContain("DISPATCH");
      expect(body.drawn).toEqual(["CUSTOMERS", "BAD_DEBT", "ORDERS"]);
      expect(body.granted).toEqual(["CUSTOMERS", "BAD_DEBT", "ORDERS"]);
    },
  );

  it("add-on read failed: every group is drawn", async () => {
    mockFeatures.mockRejectedValue(refusal(500));
    await open();
    expect(sw("Dispatch & delivery")).toBeTruthy();
    expect(screen.getAllByRole("switch")).toHaveLength(3);
  });

  it("add-ons still loading: the dialog waits (Loading) rather than drawing a group about to vanish", async () => {
    mockFeatures.mockReturnValue(new Promise(() => {}));
    mockGet.mockResolvedValue({ data: view() });
    renderWithProviders(<OperatorPermissionsDialog user={USER} onClose={onClose} />);
    expect(await screen.findByText("Loading…")).toBeTruthy();
    await waitFor(() => expect(mockGet).toHaveBeenCalled());
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("add-on on (fleet true): the Dispatch group is drawn as today", async () => {
    mockFeatures.mockResolvedValue({
      data: {
        capabilities: { fulfilment: { ...FLEET_OFF.capabilities.fulfilment, fleet: true } },
      },
    });
    await open();
    expect(sw("Dispatch & delivery")).toBeTruthy();
  });
});

describe("W-3531: the ready-made access above the switches", () => {
  const choice = (name: string) => screen.getByRole("radio", { name });
  const withAccess = (over: Partial<OperatorPermissionsView> = {}) =>
    view({ access: "EVERYTHING", ...over });

  it("the footer names the change of access", async () => {
    await open(withAccess());
    await userEvent.click(choice("Invoices only"));
    expect(screen.getByText("Access: Invoices only")).toBeInTheDocument();
    await userEvent.click(choice("Everything"));
    expect(screen.queryByText(/^Access: /)).toBeNull();
  });

  it("the note under the choices is announced", async () => {
    await open(withAccess());
    const note = screen.getByRole("status");
    await userEvent.click(choice("Invoices only"));
    expect(note).toHaveTextContent(STAFF_ACCESS_COPY.limitedNote());
    expect(screen.queryByRole("switch", { name: /any invoice/ })).toBeNull(); // an API without it
  });

  it("the switch on an invoicing access: saved alone, kept after a conflict; the note follows it", async () => {
    const stored = withAccess({ access: "INVOICES_ONLY", mayChangePrices: false });
    mockGet.mockResolvedValue({ data: stored });
    renderWithProviders(<OperatorPermissionsDialog user={USER} onClose={onClose} />);
    const toggle = await screen.findByRole("switch", { name: "Can change any invoice" });
    const note = screen.getByRole("status");
    expect(note).toHaveTextContent("reports, price changes, settings");
    expect(save()).toBeDisabled();
    await userEvent.click(toggle);
    expect(note).toHaveTextContent(
      "Can change any invoice, also a finished or sent one. Can't correct a payment.",
    );
    expect(screen.getByText("Turning on: Can change any invoice")).toBeInTheDocument();
    mockPut.mockRejectedValueOnce(refusal(409, "PERMISSIONS_VERSION_CONFLICT"));
    mockGet.mockResolvedValue({ data: { ...stored, version: 4 } });
    await userEvent.click(save());
    await screen.findByRole("alert");
    expect(toggle).toBeChecked();
    mockPut.mockResolvedValue({ data: stored });
    await userEvent.click(save());
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(2));
    expect(mockPut.mock.calls[1][1]).toMatchObject({ expectedVersion: 4, mayChangePrices: true });
    expect(mockPut.mock.calls[1][1]).not.toHaveProperty("access");
    await userEvent.click(choice("Everything"));
    expect(toggle).not.toBeInTheDocument();
  });

  it("the team table's badge ignores an access this web does not know", () => {
    const { container } = render(<StaffAccessBadge access={"SOMETHING_NEW" as StaffAccess} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("is not drawn for an API that does not know it", async () => {
    await open();
    expect(screen.queryByRole("radio")).toBeNull();
  });

  it("a ready-made access folds the switches away, keeps their states and is sent", async () => {
    mockPut.mockResolvedValue({ data: withAccess() });
    await open(withAccess());
    await userEvent.click(sw("Customers & buyer portal"));
    await userEvent.click(choice("Invoices only"));
    expect(foldedSwitch("Customers & buyer portal")).not.toBeVisible();
    await userEvent.click(choice("Everything"));
    expect(sw("Customers & buyer portal").getAttribute("aria-checked")).toBe("false");
    await userEvent.click(choice("Invoices and payments"));
    await userEvent.click(save());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mockPut).toHaveBeenCalledWith("/users/u1/permissions", {
      drawn: ["DISPATCH", "CUSTOMERS", "BAD_DEBT", "ORDERS"],
      granted: ["DISPATCH", "ORDERS"],
      expectedVersion: 3,
      access: "INVOICES_AND_PAYMENTS",
    });
  });

  it("a switch alone sends no access", async () => {
    mockPut.mockResolvedValue({ data: withAccess() });
    await open(withAccess());
    await userEvent.click(sw("Customers & buyer portal"));
    await userEvent.click(save());
    await waitFor(() => expect(mockPut).toHaveBeenCalled());
    expect(mockPut.mock.calls[0][1]).not.toHaveProperty("access");
  });

  it("somebody else saved first: says so, keeps the choice, and the next save uses the fresh version", async () => {
    await open(withAccess());
    mockPut.mockRejectedValueOnce(refusal(409, "PERMISSIONS_VERSION_CONFLICT"));
    mockGet.mockResolvedValue({ data: withAccess({ version: 4 }) });
    await userEvent.click(choice("Invoices only"));
    await userEvent.click(save());
    expect(await screen.findByRole("alert")).toHaveTextContent("Your changes are still here");
    expect(choice("Invoices only")).toBeChecked();
    mockPut.mockResolvedValue({ data: withAccess() });
    await userEvent.click(save());
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(2));
    expect(mockPut.mock.calls[1][1]).toMatchObject({ expectedVersion: 4, access: "INVOICES_ONLY" });
  });
});
