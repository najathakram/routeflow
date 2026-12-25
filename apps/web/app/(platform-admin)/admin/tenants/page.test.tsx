import * as React from "react";
import { render, screen, waitFor, fireEvent, within } from "@testing-library/react";
import AdminTenantsPage from "./page";
import { superAdminClient } from "@/lib/admin-api";

jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ children, href }: { children: React.ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));

const mockPatch = jest.fn();
const mockDelete = jest.fn();
let mockStatus = "TRIAL";
let mockExtraTenant = false;

const mockTenantRow = (id: string, slug: string, name: string) => ({
  id,
  slug,
  name,
  status: mockStatus,
  plan: "STARTER",
  planKey: "STARTER",
  trialEndsAt: null,
  businessName: name,
  counts: { users: 1, customers: 0, orders: 0 },
  createdAt: "2026-01-01T00:00:00.000Z",
});

jest.mock("@/lib/admin-api", () => ({
  superAdminClient: {
    get: jest.fn(() =>
      Promise.resolve({
        data: {
          data: [
            mockTenantRow("t-1", "acme", "Acme"),
            ...(mockExtraTenant ? [mockTenantRow("t-2", "bravo", "Bravo")] : []),
          ],
          meta: { total: 1, page: 1, limit: 50, pages: 1, deletedCount: 0 },
        },
      }),
    ),
    patch: (...args: unknown[]) => mockPatch(...args),
    delete: (...args: unknown[]) => mockDelete(...args),
  },
}));

const mockFetchPlanCatalog = jest.fn();
jest.mock("@/lib/api/platform-pricing", () => ({
  fetchPlanCatalog: () => mockFetchPlanCatalog(),
}));

function entry(planKey: string, sortOrder: number) {
  return {
    planKey,
    name: planKey,
    monthlyPrice: "0",
    annualPrice: null,
    isCustom: false,
    sortOrder,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockPatch.mockResolvedValue({ data: {} });
  mockDelete.mockResolvedValue({ data: {} });
  mockStatus = "TRIAL";
  mockExtraTenant = false;
  mockFetchPlanCatalog.mockResolvedValue({
    version: 11,
    effectiveAt: null,
    plans: [entry("GROWTH", 1), entry("STARTER", 0), entry("ENTERPRISE", 3), entry("SCALE", 2)],
  });
});

describe("REG-B857: tenants list bulk Change Plan", () => {
  it("REG-B857 T4: the bulk 'New plan' select offers the catalog plans and applies GROWTH", async () => {
    render(<AdminTenantsPage />);
    fireEvent.click(await screen.findByRole("checkbox", { name: "Select acme" }));
    fireEvent.click(screen.getByRole("button", { name: "Change plan" }));

    const select = (await screen.findByRole("combobox", { name: "New plan" })) as HTMLSelectElement;
    await waitFor(() =>
      expect(Array.from(select.options).map((o) => o.value)).toEqual([
        "STARTER",
        "GROWTH",
        "SCALE",
        "ENTERPRISE",
      ]),
    );

    fireEvent.change(select, { target: { value: "GROWTH" } });
    fireEvent.change(screen.getByLabelText("Why is this business moving?"), {
      target: { value: "Asked for more routes" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() =>
      expect(mockPatch).toHaveBeenCalledWith("/platform-admin/tenants/t-1/plan", {
        plan: "GROWTH",
        reason: "Asked for more routes",
      }),
    );
  });
  it("REG-B857 T5: while the catalog is loading, the bulk select shows the plan it will submit", async () => {
    mockFetchPlanCatalog.mockReturnValue(new Promise(() => {}));
    render(<AdminTenantsPage />);
    fireEvent.click(await screen.findByRole("checkbox", { name: "Select acme" }));
    fireEvent.click(screen.getByRole("button", { name: "Change plan" }));

    const select = (await screen.findByRole("combobox", { name: "New plan" })) as HTMLSelectElement;
    expect(Array.from(select.options).map((o) => o.value)).toEqual(["STARTER"]);
    expect(select.value).toBe("STARTER");
  });
});

describe("Back office P2: the list row no longer carries Suspend or Sign in as admin", () => {
  it.each(["TRIAL", "ACTIVE", "READ_ONLY"])(
    "a %s tenant's row has View only: no Suspend, no Sign in as admin, no Delete, no Reactivate",
    async (status) => {
      mockStatus = status;
      render(<AdminTenantsPage />);
      await screen.findByRole("link", { name: "View" });
      expect(screen.queryByRole("button", { name: "Suspend" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Sign in as admin" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Reactivate" })).toBeNull();
    },
  );

  it("a SUSPENDED tenant's row keeps Reactivate and Delete, and still no Suspend or Sign in as admin", async () => {
    mockStatus = "SUSPENDED";
    render(<AdminTenantsPage />);
    await screen.findByRole("button", { name: "Reactivate" });
    expect(screen.getByRole("button", { name: "Delete" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Suspend" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Sign in as admin" })).toBeNull();
  });

  it("Reactivate sends one PATCH to ACTIVE; a failure shows fixed copy, not the server's text", async () => {
    mockStatus = "SUSPENDED";
    render(<AdminTenantsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Reactivate" }));
    await waitFor(() =>
      expect(mockPatch).toHaveBeenCalledWith("/platform-admin/tenants/t-1/status", {
        status: "ACTIVE",
      }),
    );
    expect(mockPatch).toHaveBeenCalledTimes(1);

    mockPatch.mockRejectedValueOnce({ response: { data: { message: "db constraint x_fk" } } });
    fireEvent.click(await screen.findByRole("button", { name: "Reactivate" }));
    expect(
      await screen.findByText("Couldn't change the business's status. Try again."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/x_fk/)).toBeNull();
  });
});

describe("Back office P1: Delete on the tenants list uses the shared dialog", () => {
  it("Delete (a suspended tenant): the type-the-slug dialog; the button is red-gated on the exact slug; one DELETE", async () => {
    mockStatus = "SUSPENDED";
    render(<AdminTenantsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete Acme (acme)?" });
    const del = within(dialog).getByRole("button", { name: "Delete business" });
    expect(del).toBeDisabled();
    expect(mockDelete).not.toHaveBeenCalled();

    fireEvent.change(
      within(dialog).getByLabelText("Type the business web name to confirm deletion"),
      {
        target: { value: "acme" },
      },
    );
    expect(del).toBeEnabled();
    fireEvent.click(del);
    await waitFor(() => expect(mockDelete).toHaveBeenCalledTimes(1));
    expect(mockDelete).toHaveBeenCalledWith("/platform-admin/tenants/t-1");
  });

  it("a delete the server refuses shows FIXED copy inside the dialog (never the server's text); it stays open", async () => {
    mockStatus = "SUSPENDED";
    mockDelete.mockRejectedValueOnce({
      response: { status: 409, data: { message: "internal: tenant has live subscription rows" } },
    });
    render(<AdminTenantsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete Acme (acme)?" });
    fireEvent.change(
      within(dialog).getByLabelText("Type the business web name to confirm deletion"),
      {
        target: { value: "acme" },
      },
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete business" }));
    expect(
      await within(dialog).findByText(
        "Only a suspended business can be deleted. Suspend it first, then delete.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/internal: tenant has live subscription rows/)).toBeNull();
    expect(screen.getByRole("dialog", { name: "Delete Acme (acme)?" })).toBeInTheDocument();
  });
});

describe("SA-1: the tenants list plan filter offers the same plans as every other plan control", () => {
  it("lists the catalog plans in catalog order (not the legacy STARTER/PROFESSIONAL/ENTERPRISE)", async () => {
    render(<AdminTenantsPage />);
    const select = (await screen.findByRole("combobox", {
      name: "Filter by plan",
    })) as HTMLSelectElement;
    await waitFor(() =>
      expect(Array.from(select.options).map((o) => o.value)).toEqual([
        "",
        "STARTER",
        "GROWTH",
        "SCALE",
        "ENTERPRISE",
      ]),
    );
    expect(Array.from(select.options).map((o) => o.value)).not.toContain("PROFESSIONAL");
  });

  it("picking GROWTH asks the server for plan=GROWTH", async () => {
    render(<AdminTenantsPage />);
    const select = (await screen.findByRole("combobox", {
      name: "Filter by plan",
    })) as HTMLSelectElement;
    await waitFor(() => expect(select.options.length).toBe(5));
    fireEvent.change(select, { target: { value: "GROWTH" } });
    await waitFor(() =>
      expect(
        (superAdminClient.get as jest.Mock).mock.calls.some(([url]) =>
          String(url).includes("plan=GROWTH"),
        ),
      ).toBe(true),
    );
  });
});

describe("R49 / T49: a plan move needs a reason", () => {
  const openBulkPlanMove = async (names: string[] = ["acme"]) => {
    render(<AdminTenantsPage />);
    for (const n of names) {
      fireEvent.click(await screen.findByRole("checkbox", { name: `Select ${n}` }));
    }
    fireEvent.click(screen.getByRole("button", { name: "Change plan" }));
    return screen.findByLabelText("Why is this business moving?") as Promise<HTMLTextAreaElement>;
  };

  it("an empty reason blocks the call, shows the message under the field and moves focus to it", async () => {
    const reason = await openBulkPlanMove();
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(
      await screen.findByText("Say why this business is moving (3 to 500 characters)."),
    ).toBeInTheDocument();
    expect(mockPatch).not.toHaveBeenCalled();
    expect(reason).toHaveFocus();
    expect(reason).toHaveAttribute("aria-invalid", "true");
  });

  it("typing clears the message", async () => {
    const reason = await openBulkPlanMove();
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await screen.findByText("Say why this business is moving (3 to 500 characters).");
    fireEvent.change(reason, { target: { value: "ab" } });
    expect(screen.queryByText("Say why this business is moving (3 to 500 characters).")).toBeNull();
  });

  it("a 2-character and a 501-character reason are refused; the textarea stops at 500", async () => {
    const reason = await openBulkPlanMove();
    expect(reason).toHaveAttribute("maxlength", "500");
    fireEvent.change(reason, { target: { value: "ab" } });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(
      await screen.findByText("Say why this business is moving (3 to 500 characters)."),
    ).toBeInTheDocument();
    fireEvent.change(reason, { target: { value: "x".repeat(501) } });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(
      await screen.findByText("Say why this business is moving (3 to 500 characters)."),
    ).toBeInTheDocument();
    expect(mockPatch).not.toHaveBeenCalled();
  });

  it("a valid reason is sent, trimmed, with the plan", async () => {
    const reason = await openBulkPlanMove();
    fireEvent.change(reason, { target: { value: "  Owner agreed on the phone  " } });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1));
    expect(mockPatch).toHaveBeenCalledWith("/platform-admin/tenants/t-1/plan", {
      plan: "STARTER",
      reason: "Owner agreed on the phone",
    });
  });

  it("a bulk move posts one PATCH per business, each with the same reason", async () => {
    mockExtraTenant = true;
    const reason = await openBulkPlanMove(["acme", "bravo"]);
    fireEvent.change(reason, { target: { value: "Moving the whole group" } });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(2));
    expect(mockPatch.mock.calls.map((c) => [c[0], c[1]])).toEqual([
      ["/platform-admin/tenants/t-1/plan", { plan: "STARTER", reason: "Moving the whole group" }],
      ["/platform-admin/tenants/t-2/plan", { plan: "STARTER", reason: "Moving the whole group" }],
    ]);
  });

  it.each([
    [
      ["sent", "failed"],
      "1 business was emailed its new price. The email to Bravo could not be sent. Save again to resend it.",
    ],
    [["sent", "sent"], "2 businesses were emailed their new price."],
    [
      ["failed", "failed"],
      "The emails to Acme, Bravo could not be sent. Save again to resend them.",
    ],
    [["test_business", "test_business"], "Test businesses don't send email."],
    [["none", "skipped"], null],
  ])("W-3090: a bulk move says what happened with the mails (%s)", async (notices, said) => {
    mockExtraTenant = true;
    for (const notice of notices!) mockPatch.mockResolvedValueOnce({ data: { notice } });
    const reason = await openBulkPlanMove(["acme", "bravo"]);
    fireEvent.change(reason, { target: { value: "Moving the whole group" } });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull());
    if (said) expect(await screen.findByText(said as string)).toHaveAttribute("role", "status");
    else expect(screen.queryByText(/email/)).toBeNull();
  });

  it("W-3090: Stripe did not answer for the first business: the rest does not wait for it too", async () => {
    mockExtraTenant = true;
    mockPatch.mockResolvedValueOnce({ data: { notice: "sent", cardUnread: true } });
    const reason = await openBulkPlanMove(["acme", "bravo"]);
    fireEvent.change(reason, { target: { value: "Moving the whole group" } });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(2));
    expect(mockPatch.mock.calls[0][1]).not.toHaveProperty("skipCardRead");
    expect(mockPatch.mock.calls[1][1]).toHaveProperty("skipCardRead", true);
  });

  it("W-3090: the second save is refused: the first one's mail is still told", async () => {
    mockExtraTenant = true;
    mockPatch
      .mockResolvedValueOnce({ data: { notice: "sent" } })
      .mockRejectedValueOnce(new Error());
    const reason = await openBulkPlanMove(["acme", "bravo"]);
    fireEvent.change(reason, { target: { value: "Moving the whole group" } });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(await screen.findByText("1 business was emailed its new price.")).toBeInTheDocument();
    expect(screen.getByText("Bulk action failed")).toBeInTheDocument();
  });

  it("SA-1100 §2: the bulk plan move's Confirm is the red danger button (it changes what several businesses pay); the title stays as built", async () => {
    await openBulkPlanMove(["acme"]);
    const confirm = screen.getByRole("button", { name: "Confirm" });
    expect(confirm.className).toContain("bg-red-");
    expect(confirm.className).not.toContain("bg-indigo-");
    expect(screen.getByText(/Change plan for 1 tenant/)).toBeInTheDocument();
  });

  it("suspend and activate keep the ordinary Confirm button", async () => {
    render(<AdminTenantsPage />);
    fireEvent.click(await screen.findByRole("checkbox", { name: "Select acme" }));
    fireEvent.click(screen.getByRole("button", { name: "Suspend All" }));
    expect(screen.getByRole("button", { name: "Confirm" }).className).toContain("bg-indigo-");
  });

  it("suspend and activate do not ask for a reason", async () => {
    render(<AdminTenantsPage />);
    fireEvent.click(await screen.findByRole("checkbox", { name: "Select acme" }));
    fireEvent.click(screen.getByRole("button", { name: "Suspend All" }));
    expect(screen.queryByLabelText("Why is this business moving?")).toBeNull();
  });
});

describe("#1544: an expired impersonation lands on the tenants list", () => {
  afterEach(() => window.history.replaceState(null, "", "/"));

  it("says Impersonation ended once and drops the flag from the address", async () => {
    window.history.replaceState(null, "", "/admin/tenants?impersonation=expired");
    render(<AdminTenantsPage />);

    expect(await screen.findByRole("status")).toHaveTextContent("Impersonation ended");
    expect(window.location.search).toBe("");
  });

  it("shows no notice on an ordinary visit", async () => {
    render(<AdminTenantsPage />);
    await screen.findByRole("checkbox", { name: "Select acme" });
    expect(screen.queryByRole("status")).toBeNull();
  });
});
