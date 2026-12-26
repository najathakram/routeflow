import * as React from "react";
import { act, screen, waitFor, within, render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Providers } from "@/app/providers";
import AgentPage from "../[id]/page";
import CustomerPage from "../../customers/[id]/page";

/**
 * W-3037: End on both pages. A row that started on the business's today asks the same-day question (the tick off sends
 * the row's own start, on sends no date); any other row asks the old words and sends no date.
 */
let params = { id: "ag1" };
const get = jest.fn();
const post = jest.fn();
jest.mock("next/navigation", () => ({
  useParams: () => params,
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
  usePathname: () => "/x",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/components/ReAuthProvider", () => ({
  ReAuthProvider: ({ children }: any) => children,
}));
jest.mock("@/components/PlanGateNotice", () => ({ PlanGateNotice: () => null }));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { role: "OPERATOR" } }),
}));
jest.mock("@/lib/api/tobacco", () => ({
  ...jest.requireActual("@/lib/api/tobacco"),
  useTenantAddons: () => ({ data: { addons: ["sales_agents"] }, isLoading: false }),
  useHasAddon: () => true,
}));
jest.mock("@/lib/api/addons", () => ({
  ...jest.requireActual("@/lib/api/addons"),
  useFleetAccess: () => ({ fleet: false, loading: false }),
  useRoutesAccess: () => ({ enabled: false, resolved: true }),
}));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: (...a: unknown[]) => get(...a),
    post: (...a: unknown[]) => post(...a),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

const TODAY_START = "2026-12-25T00:00:00.000Z";
const OLD_START = "2026-12-01T00:00:00.000Z";
const STAY =
  "Approved and paid statements stay as they are, and any difference goes on the next one. A pending statement may need to be voided and made again.";
const SAME_DAY = `Ann started today. Today's sales go back to who had them before, or to nobody. ${STAY}`;
const KEEPS = `Ann stays the agent for sales up to and including today. ${STAY}`;

function serve(start: string, current: object = {}) {
  const customer = {
    id: "c1",
    businessName: "Acme Foods",
    contactName: "Pat Lee",
    createdAt: OLD_START,
    user: { status: "ACTIVE" },
    addresses: [],
  };
  const agent = {
    id: "ag1",
    name: "Ann",
    status: "ACTIVE",
    rates: [],
    customerRates: [],
    assignments: [{ id: "as1", effectiveFrom: start, customer }],
    accrualTotals: { accrued: "0", payable: "0", claimed: "0" },
  };
  get.mockImplementation((url: string) => {
    if (url === "/settings") return Promise.resolve({ data: { timezone: "America/Chicago" } });
    if (url === "/sales-agents/ag1") return Promise.resolve({ data: agent });
    if (url.endsWith("/accruals"))
      return Promise.resolve({ data: { items: [], total: 0, page: 1, limit: 25 } });
    if (url === "/sales-agents/assignments/current")
      return Promise.resolve({
        data: {
          assignment: { id: "as1", effectiveFrom: start, agent },
          customerRatePct: null,
          ...current,
        },
      });
    if (url === "/customers/c1") return Promise.resolve({ data: customer });
    if (url === "/customers/c1/statement")
      return Promise.resolve({ data: { transactions: [], creditExposure: 0 } });
    if (url === "/policies") return Promise.resolve({ data: { policies: [] } });
    return Promise.resolve({ data: [] });
  });
}

const PAGES = [
  ["agent page", AgentPage, "ag1", "End", "End Acme Foods's assignment to this agent?"],
  [
    "customer page",
    CustomerPage,
    "c1",
    "Remove",
    "Remove this customer's sales agent attribution?",
  ],
] as const;

/** Renders the page, waits for the zone, then presses the page's button. */
async function open(Page: React.ComponentType, id: string, button: string, clickAt?: string) {
  params = { id };
  render(
    <Providers>
      <Page />
    </Providers>,
  );
  const press = await screen.findByRole("button", { name: button });
  await waitFor(() => expect(get).toHaveBeenCalledWith("/settings"));
  await new Promise((r) => setTimeout(r, 0));
  if (clickAt) jest.setSystemTime(new Date(clickAt));
  await userEvent.click(press);
  return within(await screen.findByRole("dialog"));
}
const confirm = (dialog: ReturnType<typeof within>) =>
  userEvent.click(dialog.getByRole("button", { name: "End assignment" }));
const sent = () => post.mock.calls[0][1];

beforeEach(() => {
  jest.clearAllMocks();
  // Only the clock is faked: 8 PM on Dec 25 in Chicago.
  jest.useFakeTimers({ advanceTimers: true }).setSystemTime(new Date("2026-12-26T02:00:00.000Z"));
  post.mockResolvedValue({ data: { closed: 1 } });
});
afterEach(() => jest.useRealTimers());

describe.each(PAGES)("End on the %s", (_name, Page, id, button, question) => {
  it("a start today, tick off: the row's id and its own start", async () => {
    serve(TODAY_START);
    const dialog = await open(Page, id, button);
    expect(dialog.getByText("End Ann's assignment?")).toBeInTheDocument();
    expect(dialog.getByText(SAME_DAY)).toBeInTheDocument();
    expect(dialog.getByRole("checkbox", { name: "Count today's sales for Ann" })).not.toBeChecked();
    await confirm(dialog);
    expect(sent()).toEqual({ customerId: "c1", assignmentId: "as1", effectiveTo: TODAY_START });
  });

  it("a start today, tick on: no date; the tick is off again next time", async () => {
    serve(TODAY_START);
    const dialog = await open(Page, id, button);
    await userEvent.click(dialog.getByRole("checkbox"));
    await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await userEvent.click(screen.getByRole("button", { name: button }));
    const again = within(await screen.findByRole("dialog"));
    expect(again.getByRole("checkbox")).not.toBeChecked();
    await userEvent.click(again.getByRole("checkbox"));
    await confirm(again);
    expect(sent()).toEqual({ customerId: "c1", assignmentId: "as1" });
  });

  it.each([
    ["an older row", OLD_START, undefined],
    ["rendered before midnight, clicked after", TODAY_START, "2026-12-26T06:05:00.000Z"],
  ])("%s: the old words, no date", async (_n, start, clickAt) => {
    serve(start);
    const dialog = await open(Page, id, button, clickAt);
    expect(dialog.getByText(question)).toBeInTheDocument();
    expect(dialog.getByText(KEEPS)).toBeInTheDocument();
    expect(dialog.queryByRole("checkbox")).toBeNull();
    await confirm(dialog);
    expect(sent()).toEqual({ customerId: "c1", assignmentId: "as1" });
  });
});

it("W-3123: a start still ahead: nothing said about today", async () => {
  serve("2026-12-26T00:00:00.000Z");
  const dialog = await open(AgentPage, "ag1", "End");
  expect(dialog.getByText("End Acme Foods's assignment to this agent?")).toBeInTheDocument();
  expect(dialog.queryByText(/stays the agent/)).toBeNull();
});

it("W-3123: the zone is not known yet: nothing said about today", async () => {
  serve("2026-12-26T00:00:00.000Z");
  const answer = get.getMockImplementation()!;
  get.mockImplementation((url: string) =>
    url === "/settings" ? new Promise(() => {}) : answer(url),
  );
  const dialog = await open(AgentPage, "ag1", "End");
  expect(dialog.queryByText(/stays the agent/)).toBeNull();
});

describe("W-3123: the customer page after End", () => {
  const show = (current: object) => {
    serve("2026-12-26T00:00:00.000Z", current);
    params = { id: "c1" };
    render(
      <Providers>
        <CustomerPage />
      </Providers>,
    );
  };
  it("nobody from tomorrow: says who still has today", async () => {
    show({ assignment: null, todayAgent: "Ben" });
    expect(
      await screen.findByText("No agent from tomorrow. Ben stays the agent for today's sales."),
    ).toBeInTheDocument();
  });
  it("another agent from tomorrow: says who still has today", async () => {
    show({ todayAgent: "Ben" });
    expect(
      await screen.findByText(/Since .* · Ben stays the agent for today's sales\./),
    ).toBeInTheDocument();
  });
  it.each([[{ assignment: null, todayAgent: null }], [{ assignment: null }]])(
    "nobody today either, or an older server: the words as before",
    async (current) => {
      show(current);
      expect(await screen.findByText("No agent assigned (house account).")).toBeInTheDocument();
    },
  );
});

describe("what comes back", () => {
  const end = async () => {
    serve(OLD_START);
    await confirm(await open(AgentPage, "ag1", "End"));
  };
  const agentReads = () => get.mock.calls.filter((c) => c[0] === "/sales-agents/ag1").length;

  it("already ended: says so and reads the row again", async () => {
    post.mockResolvedValue({ data: { closed: 0 } });
    await end();
    expect(await screen.findByText("Already ended")).toBeInTheDocument();
    await waitFor(() => expect(agentReads()).toBe(2));
  });

  it("another agent holds the customer: the sentence, and the row is read again", async () => {
    const data = { message: "server text", agentName: "Ben" };
    post.mockRejectedValue(
      Object.assign(new Error("refused"), { response: { status: 409, data } }),
    );
    await end();
    expect(
      await screen.findByText("Ben is the agent now. Check, then try again."),
    ).toBeInTheDocument();
    await waitFor(() => expect(agentReads()).toBe(2));
  });

  it("another agent holds the customer, and the page was left while it saved: still said", async () => {
    serve(OLD_START);
    let refuse = (_e: unknown) => {};
    post.mockReturnValue(new Promise((_ok, no) => (refuse = no)));
    let leave = () => {};
    function Leaving() {
      const [gone, setGone] = React.useState(false);
      leave = () => setGone(true);
      return gone ? <p>Another page</p> : <AgentPage />;
    }
    await confirm(await open(Leaving, "ag1", "End"));
    act(() => leave());
    expect(screen.getByText("Another page")).toBeInTheDocument();
    const data = { message: "server text", agentName: "Ben" };
    refuse(Object.assign(new Error("refused"), { response: { status: 409, data } }));
    expect(
      await screen.findByText("Ben is the agent now. Check, then try again."),
    ).toBeInTheDocument();
  });
});
