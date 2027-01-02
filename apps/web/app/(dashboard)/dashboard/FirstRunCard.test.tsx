import * as React from "react";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import { API_ERROR_CODES } from "@routeflow/types";
import type { FirstRunStatus } from "@routeflow/types";
import { createTestQueryClient } from "@/test-utils/render";
import type { OperatorNavContext } from "../_components/build-operator-nav";
import { OperatorNavContextProvider } from "../_components/operator-nav-context";
import { FirstRunCard, firstRunErrorLine } from "./FirstRunCard";

/**
 * W1 (COPY 2p): the first question. Pending shows three ticks and one button; "Choose at least one." is local;
 * an answer posts only the three booleans; the done state carries the Workspace ID and next steps by what was ticked.
 */
const mockPost = jest.fn();
const mockGet = jest.fn();
const mockPatch = jest.fn();
const mockPut = jest.fn();
let mockRole = "OPERATOR";
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    post: (...a: unknown[]) => mockPost(...a),
    get: (...a: unknown[]) => mockGet(...a),
    patch: (...a: unknown[]) => mockPatch(...a),
    put: (...a: unknown[]) => mockPut(...a),
  },
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", tenantId: "t1", role: mockRole } }),
}));

const shown = () =>
  !!screen.queryByTestId("first-run-card") || !!screen.queryByTestId("first-run-done");

const base: FirstRunStatus = {
  state: "pending",
  workspaceId: "acme-trial",
  delivery: false,
  shipping: false,
  counter: false,
  hasOrder: false,
};

beforeEach(() => {
  mockPost.mockReset();
  mockGet.mockReset();
  mockPatch.mockReset();
  mockPut.mockReset();
  mockRole = "OPERATOR";
});

describe("FirstRunCard", () => {
  it("renders nothing without a state (not a new sign-up, a failed read, or still loading)", () => {
    const { rerender } = renderWithProviders(<FirstRunCard status={undefined} />);
    expect(shown()).toBe(false);
    rerender(<FirstRunCard status={{ ...base, state: null }} />);
    expect(shown()).toBe(false);
    rerender(<FirstRunCard status={{ ...base, state: "closed" }} />);
    expect(shown()).toBe(false);
  });

  it("asks one question with three ticks, one button and the change-later line", () => {
    renderWithProviders(<FirstRunCard status={base} />);
    expect(screen.getByText("How do orders reach your customers?")).toBeInTheDocument();
    expect(screen.getByLabelText("We deliver with our own trucks")).not.toBeChecked();
    expect(screen.getByLabelText("We ship by carrier")).not.toBeChecked();
    expect(screen.getByLabelText("Customers pick up or buy at the counter")).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Set up my account" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "hello@routeflow.info" })).toHaveAttribute(
      "href",
      "mailto:hello@routeflow.info",
    );
  });

  it("each tick row is at least 44px tall (a finger target, not just the 16px box)", () => {
    renderWithProviders(<FirstRunCard status={base} />);
    for (const name of [
      "We deliver with our own trucks",
      "We ship by carrier",
      "Customers pick up or buy at the counter",
    ]) {
      expect(screen.getByLabelText(name).closest("label")).toHaveClass("min-h-[44px]");
    }
  });

  it("nothing ticked: says 'Choose at least one.' and sends nothing", async () => {
    renderWithProviders(<FirstRunCard status={base} />);
    await userEvent.click(screen.getByRole("button", { name: "Set up my account" }));
    expect(await screen.findByText("Choose at least one.")).toBeInTheDocument();
    expect(mockPost).not.toHaveBeenCalled();
  });

  it("posts exactly the three booleans, then shows the ready state with the Workspace ID", async () => {
    mockPost.mockResolvedValue({ data: { outcome: "applied", state: "answered" } });
    renderWithProviders(<FirstRunCard status={base} />);
    await userEvent.click(screen.getByLabelText("We ship by carrier"));
    await userEvent.click(screen.getByRole("button", { name: "Set up my account" }));
    await waitFor(() =>
      expect(mockPost).toHaveBeenCalledWith("/settings/fulfilment/first-run", {
        delivery: false,
        shipping: true,
        counter: false,
      }),
    );
    expect(await screen.findByText("Your account is ready.")).toBeInTheDocument();
    expect(screen.getByText("acme-trial")).toBeInTheDocument();
    expect(screen.getByText(/You.ll need it to sign in\./)).toBeInTheDocument();
  });

  it("a kept setup says so and adds no error", async () => {
    mockPost.mockResolvedValue({ data: { outcome: "kept", state: "closed" } });
    renderWithProviders(<FirstRunCard status={base} />);
    await userEvent.click(screen.getByLabelText("We deliver with our own trucks"));
    await userEvent.click(screen.getByRole("button", { name: "Set up my account" }));
    expect(
      await screen.findByRole("heading", {
        name: "Your account is already set up, so we left it as it is.",
      }),
    ).toBeInTheDocument();
    // A kept setup may be half set up (the owner is told so): it is never also called "ready".
    expect(screen.queryByText("Your account is ready.")).not.toBeInTheDocument();
    expect(screen.getByText("acme-trial")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("a carrier in transit keeps the card open with the mapped line", async () => {
    mockPost.mockRejectedValue({
      response: { status: 409, data: { code: API_ERROR_CODES.FULFILMENT_CARRIER_IN_TRANSIT } },
    });
    renderWithProviders(<FirstRunCard status={base} />);
    await userEvent.click(screen.getByLabelText("We deliver with our own trucks"));
    await userEvent.click(screen.getByRole("button", { name: "Set up my account" }));
    expect(
      await screen.findByText(
        "Orders are with the carrier right now. Try again once they're delivered.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Set up my account" })).toBeEnabled();
  });

  describe("after the answer", () => {
    const done = (over: Partial<FirstRunStatus>): FirstRunStatus => ({
      ...base,
      state: "answered",
      ...over,
    });

    it("delivery adds the address, driver and route steps", () => {
      renderWithProviders(<FirstRunCard status={done({ delivery: true })} />);
      expect(screen.getByRole("link", { name: "Add your business address" })).toHaveAttribute(
        "href",
        "/settings?tab=profile#business-address",
      );
      expect(screen.getByRole("link", { name: "Add a driver" })).toHaveAttribute(
        "href",
        "/drivers",
      );
      expect(screen.getByRole("link", { name: "Plan your first route" })).toHaveAttribute(
        "href",
        "/routes/create",
      );
      expect(screen.queryByRole("link", { name: "Start a counter sale" })).not.toBeInTheDocument();
    });

    it("a counter adds the counter sale step; shipping alone adds neither", () => {
      const { rerender } = renderWithProviders(<FirstRunCard status={done({ counter: true })} />);
      expect(screen.getByRole("link", { name: "Start a counter sale" })).toHaveAttribute(
        "href",
        "/orders/counter-sale",
      );
      rerender(<FirstRunCard status={done({ shipping: true })} />);
      expect(screen.queryByRole("link", { name: "Add a driver" })).not.toBeInTheDocument();
      expect(screen.queryByRole("link", { name: "Start a counter sale" })).not.toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Add your products" })).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Take your first order" })).toBeInTheDocument();
    });

    it("lists the steps in COPY 2p order: products, customers, first order, then the delivery and counter steps", () => {
      renderWithProviders(<FirstRunCard status={done({ delivery: true, counter: true })} />);
      expect(screen.getAllByRole("link").map((a) => a.textContent)).toEqual([
        "Add your products",
        "Add your customers",
        "Take your first order",
        "Add your business address",
        "Add a driver",
        "Plan your first route",
        "Start a counter sale",
      ]);
    });

    it("goes away once a first order exists", () => {
      renderWithProviders(<FirstRunCard status={done({ shipping: true, hasOrder: true })} />);
      expect(shown()).toBe(false);
    });
  });
});

describe("useAnswerFirstRun success", () => {
  it("F2: a saved answer re-reads the tenant's features, so Dispatch and Counter sale show with no reload", async () => {
    mockPost.mockResolvedValue({ data: { outcome: "applied", state: "answered" } });
    const queryClient = createTestQueryClient();
    const invalidate = jest.spyOn(queryClient, "invalidateQueries");
    renderWithProviders(<FirstRunCard status={base} />, { queryClient });
    await userEvent.click(screen.getByLabelText("We deliver with our own trucks"));
    await userEvent.click(screen.getByRole("button", { name: "Set up my account" }));
    await screen.findByText("Your account is ready.");
    // The menu and the capability answers live under ["tenant"]; the card's own status under ["first-run"].
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["tenant"] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["first-run"] });
  });
});

describe("useAnswerFirstRun errors", () => {
  it("opts out of the global toast (the card words every refusal, and a closed question shows none)", async () => {
    mockPost.mockRejectedValue({
      response: { status: 409, data: { code: API_ERROR_CODES.FIRST_RUN_CLOSED } },
    });
    const seen: unknown[] = [];
    const queryClient = createTestQueryClient();
    queryClient.getMutationCache().subscribe((e) => {
      if (e.type === "updated" && e.action.type === "error") seen.push(e.mutation.meta);
    });
    renderWithProviders(<FirstRunCard status={base} />, { queryClient });
    await userEvent.click(screen.getByLabelText("We ship by carrier"));
    await userEvent.click(screen.getByRole("button", { name: "Set up my account" }));
    await waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]).toEqual({ localErrorToast: true });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

describe("firstRunErrorLine", () => {
  it("a closed question is not an error line (the re-read removes the card)", () => {
    expect(
      firstRunErrorLine({ response: { data: { code: API_ERROR_CODES.FIRST_RUN_CLOSED } } }),
    ).toBeNull();
  });
  it("anything else gets one plain line that does not promise a retry (a 403 stays a 403)", () => {
    const line = firstRunErrorLine({ response: { status: 403, data: { code: "FORBIDDEN" } } });
    expect(line).toBe(
      "We couldn't set up your account. If this keeps happening, email hello@routeflow.info.",
    );
    expect(line).not.toMatch(/try again/i);
    expect(firstRunErrorLine(new Error("boom"))).toBe(line);
  });
});

/**
 * W-1501 P4: the screen setup offer on the ready card. Admins only, never after "kept", never when the menu read failed.
 * The apply and undo themselves are pinned in InterfacePresetSheet.test.tsx; here the card's gates and its one-tap path.
 */
const navCtx: OperatorNavContext = {
  role: "TENANT_ADMIN",
  canActAsDriver: false,
  routesAccess: true,
  deliveryAccess: true,
  addonsLoading: false,
  hasSalesAgents: false,
  counterEnabled: false,
  regulatedLoading: false,
  regulatedSections: [],
  insightsAccess: false,
  plan: { flags: undefined, resolved: true, failed: false },
  modes: undefined,
};
const ready: FirstRunStatus = { ...base, state: "answered", delivery: true };
const rows: Record<string, { version: number; doc: unknown } | null> = {};
let menuReadFails = false;
let rolesFail = false;
const answerGets = () => {
  menuReadFails = false;
  rolesFail = false;
  for (const k of ["builtin:TENANT_ADMIN", "builtin:OPERATOR"]) rows[k] = null;
  mockGet.mockImplementation((url: string) => {
    if (url === "/settings") {
      return menuReadFails
        ? Promise.reject(new Error("down"))
        : Promise.resolve({ data: { navLayout: { pinned: [], order: [], hidden: [] } } });
    }
    if (url === "/settings/nav-layout/previous") {
      return Promise.resolve({
        data: { previous: { pinned: [], order: [], hidden: [] }, undoOf: "row-1" },
      });
    }
    const role = /roles\/(.+)$/.exec(url)?.[1] ?? "";
    if (rolesFail) return Promise.reject(new Error("down"));
    return Promise.resolve({
      data: { roleScopeId: role, role: rows[role] ?? null, personalCount: 0 },
    });
  });
  mockPut.mockImplementation((_u: string, b: { expectedVersion: number }) =>
    Promise.resolve({ data: { version: b.expectedVersion + 1 } }),
  );
  mockPatch.mockImplementation((_u: string, b: unknown) => Promise.resolve({ data: b }));
};
const renderReady = (status: FirstRunStatus = ready) =>
  renderWithProviders(
    <OperatorNavContextProvider value={navCtx}>
      <FirstRunCard status={status} />
    </OperatorNavContextProvider>,
  );

describe("FirstRunCard screen setup offer", () => {
  beforeEach(answerGets);

  const notNow = async () => {
    await userEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(screen.queryByText("Set up your screens")).not.toBeInTheDocument();
  };

  it("Not now works after Undo", async () => {
    mockRole = "TENANT_ADMIN";
    renderReady();
    await userEvent.click(await screen.findByRole("button", { name: "Use this" }));
    await userEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await screen.findByText("Screen setup undone.");
    await notNow();
  });

  it("Not now works on 'Already set up this way'", async () => {
    mockRole = "TENANT_ADMIN";
    renderReady({ ...ready, delivery: false, counter: true }); // Standard: nothing to change
    await userEvent.click(await screen.findByRole("button", { name: "Use this" }));
    await screen.findByText("Already set up this way. Nothing changed.");
    await notNow();
  });

  it("Not now works after the could-not-save message", async () => {
    mockRole = "TENANT_ADMIN";
    renderReady();
    await screen.findByRole("button", { name: "Use this" });
    rolesFail = true;
    await userEvent.click(screen.getByRole("button", { name: "Use this" }));
    await screen.findByText("Couldn't save your setup. Nothing changed. Try again.");
    await notNow();
  });

  it("Not now works next to Try again", async () => {
    mockRole = "TENANT_ADMIN";
    mockPatch.mockRejectedValueOnce({
      response: { status: 409, data: { code: "NAV_LAYOUT_CHANGED" } },
    });
    renderReady();
    await userEvent.click(await screen.findByRole("button", { name: "Use this" }));
    await screen.findByRole("button", { name: "Try again" });
    await notNow();
  });

  it("Use this stays off until the answered ticks are known", async () => {
    mockRole = "TENANT_ADMIN";
    renderReady({ ...ready, delivery: undefined as unknown as boolean });
    expect(await screen.findByRole("button", { name: "Use this" })).toBeDisabled();
  });

  it("buttons are 44 px tall at phone width", async () => {
    mockRole = "TENANT_ADMIN";
    renderReady();
    for (const name of ["Use this", "See other setups", "Not now"]) {
      expect((await screen.findByRole("button", { name })).className).toContain("min-h-[44px]");
    }
  });

  it("applying from the sheet and closing it puts focus on the card's result line", async () => {
    mockRole = "TENANT_ADMIN";
    renderReady();
    await userEvent.click(await screen.findByRole("button", { name: "See other setups" }));
    await userEvent.click(await screen.findByRole("button", { name: "Use this setup" }));
    await screen.findByRole("button", { name: "Undo screen setup" });
    await userEvent.click(screen.getAllByRole("button", { name: "Close" })[0]);
    const line = await screen.findByText("Your menu and dashboard are set up for Delivery first.");
    await waitFor(() => expect(line).toHaveFocus());
  });

  it("an admin on the ready state sees Set up your screens with the suggested setup, Use this, See other setups and Not now", async () => {
    mockRole = "TENANT_ADMIN";
    renderReady();
    expect(await screen.findByText("Set up your screens")).toBeInTheDocument();
    expect(screen.getByText("Delivery first")).toBeInTheDocument();
    for (const name of ["Use this", "See other setups", "Not now"]) {
      expect(screen.getByRole("button", { name })).toBeInTheDocument();
    }
    await userEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(screen.queryByText("Set up your screens")).not.toBeInTheDocument();
  });

  it("no screen-setup block for a non-admin, on the kept outcome, or when the menu read failed", async () => {
    // a non-admin
    const first = renderReady();
    await waitFor(() => expect(screen.getByTestId("first-run-done")).toBeInTheDocument());
    expect(screen.queryByText("Set up your screens")).not.toBeInTheDocument();
    first.unmount();
    // the menu read failed
    mockRole = "TENANT_ADMIN";
    menuReadFails = true;
    const second = renderReady();
    await waitFor(() => expect(mockGet).toHaveBeenCalledWith("/settings"));
    expect(screen.queryByText("Set up your screens")).not.toBeInTheDocument();
    second.unmount();
    // the kept outcome
    menuReadFails = false;
    mockPost.mockResolvedValue({ data: { outcome: "kept", state: "closed" } });
    renderWithProviders(
      <OperatorNavContextProvider value={navCtx}>
        <FirstRunCard status={{ ...base, state: "pending" }} />
      </OperatorNavContextProvider>,
    );
    await userEvent.click(screen.getByLabelText("We deliver with our own trucks"));
    await userEvent.click(screen.getByRole("button", { name: "Set up my account" }));
    await screen.findByText("Your account is already set up, so we left it as it is.");
    expect(screen.queryByText("Set up your screens")).not.toBeInTheDocument();
  });

  it("Use this applies the suggested setup and shows the done line with Undo", async () => {
    mockRole = "TENANT_ADMIN";
    renderReady();
    await userEvent.click(await screen.findByRole("button", { name: "Use this" }));
    expect(
      await screen.findByText("Your menu and dashboard are set up for Delivery first."),
    ).toBeInTheDocument();
    expect(mockPatch).toHaveBeenCalledTimes(1);
    expect(mockPut).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: "Undo" })).toBeInTheDocument();
    // Undo puts the card back to its first state
    await userEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(await screen.findByText("Screen setup undone.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Use this" })).toHaveFocus();
  });
});

it("W-2923: an Invoices only business gets no order, driver or route step", () => {
  const status = { ...base, state: "answered", delivery: true, counter: true } as FirstRunStatus;
  const links = () => screen.getAllByRole("link").map((a) => a.getAttribute("href"));
  const { rerender } = renderWithProviders(<FirstRunCard status={status} />);
  const before = links();
  rerender(<FirstRunCard status={status} invoicesOnly />);
  const gone = ["/orders/new", "/drivers", "/routes/create"];
  expect(before).toEqual(expect.arrayContaining(gone));
  expect(links()).toEqual(before.filter((href) => !gone.includes(href ?? "")));
});
