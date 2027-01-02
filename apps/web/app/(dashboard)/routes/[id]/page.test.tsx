import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@routeflow/ui/web";
import RouteRunDetailPage from "./page";

const mockRun = jest.fn();
const mockAuth = jest.fn();

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "run1" }),
  useRouter: () => ({ push: jest.fn() }),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/auth-context", () => ({ useAuth: () => mockAuth() }));
jest.mock("@/lib/api/drivers", () => ({
  useDrivers: () => ({ data: undefined }),
  useDriver: () => ({ data: undefined }),
}));
jest.mock("./RouteMap", () => ({ RouteMap: () => null }));
jest.mock("../_components/EditRunModal", () => ({ EditRunModal: () => null }));
jest.mock("@/components/ArrivedStopSheet", () => ({ ArrivedStopSheet: () => null }));
jest.mock("@/lib/api/routes", () => {
  const mutation = () => ({ mutate: jest.fn(), isPending: false });
  return {
    useRouteRun: () => ({ data: mockRun(), isLoading: false, isError: false }),
    useRoute: () => ({ data: undefined }),
    useRouteSettings: () => ({ data: undefined }),
    useStopPod: () => ({ data: undefined }),
    useOptimizeRoute: mutation,
    useReorderRunStops: mutation,
    useDeleteRouteRun: mutation,
    useUpdateRouteRunStatus: mutation,
    useUpdateRoutePlanning: mutation,
    useRouteVariants: mutation,
    useApplyRouteVariant: mutation,
  };
});

const cash = { cashTotal: 60, checkTotal: 0, count: 1 };
const noCash = { cashTotal: 0, checkTotal: 0, count: 0 };
const ACTIONS = ["Edit", "Cancel run", "Delete", "Optimize", "Settle run", "Finish run", "Amend"];

function actionsFor(role: string, over: Record<string, unknown>): string[] {
  mockAuth.mockReturnValue({ user: { id: "u1", role } });
  mockRun.mockReturnValue({
    id: "run1",
    routeId: "r1",
    stops: [],
    route: { name: "North loop" },
    driver: { id: "d1", contactName: "Sam" },
    collectedPayments: noCash,
    settlementNote: null,
    ...over,
  });
  const { unmount } = render(
    <QueryClientProvider client={new QueryClient()}>
      <ToastProvider>
        <RouteRunDetailPage />
      </ToastProvider>
    </QueryClientProvider>,
  );
  const shown = ACTIONS.filter((name) => screen.queryByRole("button", { name }));
  unmount();
  return shown;
}

describe("W-4039: the run page gives the owner account the office's actions", () => {
  it.each([
    ["planned", { status: "SCHEDULED" }, ["Edit", "Delete", "Optimize"]],
    [
      "in progress, cash to settle",
      { status: "IN_PROGRESS", collectedPayments: cash },
      ["Edit", "Cancel run", "Optimize", "Settle run"],
    ],
    [
      "in progress, nothing to settle",
      { status: "IN_PROGRESS" },
      ["Edit", "Cancel run", "Optimize", "Finish run"],
    ],
    ["finished and settled", { status: "COMPLETED", settlementNote: "Counted" }, ["Amend"]],
    ["cancelled with cash", { status: "CANCELLED", collectedPayments: cash }, ["Settle run"]],
  ])("%s", (_state, run, expected) => {
    expect(actionsFor("OPERATOR", run)).toEqual(expected);
    expect(actionsFor("DRIVER", run)).toEqual([]);
    expect(actionsFor("TENANT_ADMIN", run)).toEqual(expected);
  });
});
