import * as React from "react";
import Link from "next/link";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { renderWithProviders } from "@/test-utils/render";
import { RecordKitProvider } from "@/components/record-kit/record-leave-guard";
import { apiClient } from "@/lib/api-client";
import SalesAgentDetailPage from "./page";

/**
 * W-1502 PR1: the Contact card holds an inline edit (name, email, phone, notes). With the record kit mounted (the real
 * hook and provider, as in the app), a dirty card asks "Discard your changes?" before a link or a tab close takes the
 * person away; a clean card, an undone edit, a saved edit and a cancelled edit ask nothing.
 */
const appRouter = {
  push: jest.fn(),
  replace: jest.fn(),
  refresh: jest.fn(),
  back: jest.fn(),
  forward: jest.fn(),
  prefetch: jest.fn(),
};
jest.mock("next/navigation", () => {
  const { useContext } = jest.requireActual<typeof import("react")>("react");
  const { AppRouterContext: Ctx } = jest.requireActual<
    typeof import("next/dist/shared/lib/app-router-context.shared-runtime")
  >("next/dist/shared/lib/app-router-context.shared-runtime");
  return { useParams: () => ({ id: "ag1" }), useRouter: () => useContext(Ctx) };
});
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { role: "OPERATOR" } }),
}));
jest.mock("@/lib/api/tobacco", () => ({
  useTenantAddons: () => ({ data: { addons: ["sales_agents"] }, isLoading: false }),
}));
jest.mock("@/lib/api/customers", () => ({ useCustomers: () => ({ data: { data: [] } }) }));
jest.mock("../_components/AssignCustomersModal", () => ({ AssignCustomersModal: () => null }));
jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn(), patch: jest.fn() } }));

const get = apiClient.get as jest.Mock;
const patch = apiClient.patch as jest.Mock;

const agent = {
  id: "ag1",
  name: "Acme Agent",
  email: "agent@acme.test",
  phone: "555-0100",
  notes: "",
  status: "ACTIVE",
  rates: [],
  customerRates: [],
  assignments: [],
  accrualTotals: { accrued: "0", payable: "0", claimed: "0" },
};

/** How the agent's own GET answers after the first read: held pending, or failing (a save's refetch). */
function serve(later: "pending" | "fail" | "ok" = "ok") {
  let agentReads = 0;
  get.mockImplementation((url: string) => {
    if (url.endsWith("/accruals")) {
      return Promise.resolve({ data: { items: [], total: 0, page: 1, limit: 20 } });
    }
    agentReads += 1;
    if (agentReads === 1 || later === "ok") return Promise.resolve({ data: agent });
    return later === "pending" ? new Promise(() => {}) : Promise.reject(new Error("offline"));
  });
}

function renderPage() {
  return renderWithProviders(
    <AppRouterContext.Provider value={appRouter as never}>
      <RecordKitProvider>
        {/* stands in for the header's back link (W-2538) */}
        <Link href="/sales-agents">Sales agents</Link>
        <SalesAgentDetailPage />
      </RecordKitProvider>
    </AppRouterContext.Provider>,
  );
}

const phone = () => screen.getByLabelText("Phone");
const prompt = () => screen.queryByText("Discard your changes?");
/** A plain left click on the page's own back link; returns whether the guard stopped it. */
function clickBackLink() {
  const click = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
  act(() => {
    screen.getByRole("link", { name: /Sales agents/ }).dispatchEvent(click);
  });
  return click.defaultPrevented;
}
function closeTab() {
  const unload = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(unload);
  return unload.defaultPrevented;
}
async function openClean() {
  renderPage();
  await screen.findByLabelText("Phone");
}

beforeEach(() => {
  jest.clearAllMocks();
  serve();
});

describe("sales agent Contact card — leave guard", () => {
  it("a clean card asks nothing for a link or a tab close", async () => {
    await openClean();
    expect(clickBackLink()).toBe(false);
    expect(prompt()).toBeNull();
    expect(closeTab()).toBe(false);
  });

  it("a typed phone asks before a link and before a tab close; Keep editing keeps the value", async () => {
    await openClean();
    await userEvent.clear(phone());
    await userEvent.type(phone(), "555-0199");
    expect(closeTab()).toBe(true);
    expect(clickBackLink()).toBe(true);
    expect(await screen.findByText("Discard your changes?")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(phone()).toHaveValue("555-0199");
    expect(appRouter.push).not.toHaveBeenCalled();
  });

  it("Discard in the question follows the link through the router", async () => {
    await openClean();
    await userEvent.type(phone(), "9");
    expect(clickBackLink()).toBe(true);
    await userEvent.click(await screen.findByRole("button", { name: "Discard" }));
    await waitFor(() => expect(appRouter.push).toHaveBeenCalledWith("/sales-agents"));
  });

  it("an edit typed back to the saved value is clean again", async () => {
    await openClean();
    await userEvent.type(phone(), "9");
    await userEvent.type(phone(), "{Backspace}");
    expect(closeTab()).toBe(false);
    expect(clickBackLink()).toBe(false);
    expect(prompt()).toBeNull();
  });

  it("Cancel drops the edit and the card asks nothing", async () => {
    await openClean();
    await userEvent.type(phone(), "9");
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(phone()).toHaveValue("555-0100");
    expect(closeTab()).toBe(false);
    expect(clickBackLink()).toBe(false);
    expect(prompt()).toBeNull();
  });

  it.each(["pending", "fail"] as const)(
    "no prompt right after Save, even while the refetch is %s",
    async (later) => {
      serve(later);
      patch.mockResolvedValue({ data: { ...agent, phone: "555-0199" } });
      await openClean();
      await userEvent.clear(phone());
      await userEvent.type(phone(), "555-0199");
      expect(closeTab()).toBe(true);
      await userEvent.click(screen.getByRole("button", { name: "Save" }));
      await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(closeTab()).toBe(false));
      expect(clickBackLink()).toBe(false);
      expect(prompt()).toBeNull();
      expect(fireEvent.click(document.body)).toBe(true);
    },
  );
});
