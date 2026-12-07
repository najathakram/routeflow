import * as React from "react";
import { MutationCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import type { NavLayout } from "@routeflow/types";
import { useToast } from "@routeflow/ui/web";
import { renderWithProviders } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import { handleMutationError } from "@/lib/mutation-error-toast";
import type { OperatorNavContext } from "../../_components/build-operator-nav";
import { OperatorNavContextProvider } from "../../_components/operator-nav-context";
import { SidebarEditor } from "./SidebarEditor";

jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn(), patch: jest.fn() },
}));
const get = apiClient.get as jest.Mock;
const patch = apiClient.patch as jest.Mock;

/**
 * R-2560: a refused menu save or Undo shows EXACTLY ONE toast. `renderWithProviders` has no MutationCache, so a
 * second (app-wide) toast was invisible to the other tests. This wraps the editor in the same QueryClient that
 * `app/providers.tsx` builds: a `MutationCache` whose `onError` calls the real `handleMutationError` with the real
 * toast. Both screens of `useUpdateNavLayout` (Save, Undo) own their error line, so the app-wide one must stay off.
 */
const ctx: OperatorNavContext = {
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
const earlier: NavLayout = { pinned: ["/invoices"], order: [], hidden: [] };
const offer = {
  previous: earlier,
  undoOf: "row-2",
  savedBy: "Pat",
  savedAt: "2026-12-07T15:04:00Z",
};

/** The QueryClient of `app/providers.tsx` (QueryProviders), minus the auth and read-only wiring these screens never reach. */
function AppQueryProviders({ children }: { children: React.ReactNode }) {
  const { toast } = useToast();
  const client = React.useRef(
    new QueryClient({
      mutationCache: new MutationCache({
        onError: (error, _variables, _context, mutation) =>
          handleMutationError(error, mutation, toast, { push: jest.fn() }),
      }),
      defaultOptions: { queries: { retry: false, staleTime: 0 }, mutations: { retry: false } },
    }),
  ).current;
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

const refuse = (status: number, code?: string, message = "server words") =>
  patch.mockRejectedValue({ response: { status, data: { ...(code ? { code } : {}), message } } });

/** Every toast on screen, as its text (Radix gives each toast root role="status"). */
const toasts = () =>
  screen
    .queryAllByRole("status")
    .map((el) => (el.textContent ?? "").replace(/^Notification /, ""))
    .filter(Boolean);

const NAV_CHANGED = "The menu changed since you opened this page. Reload to see the latest.";
const BUSY = "Someone else is changing the menu. Try again in a moment.";
const UNDO_FAILED = "Couldn't undo the change. Try again.";
const SAVE_FAILED = "Couldn't save the sidebar. Try again.";

beforeEach(() => {
  get.mockReset();
  patch.mockReset();
  get.mockImplementation((url: string) =>
    Promise.resolve({
      data:
        url === "/settings/nav-layout/previous"
          ? offer
          : { navLayout: { pinned: [], order: [], hidden: [] } },
    }),
  );
});

function renderApp() {
  return renderWithProviders(
    <AppQueryProviders>
      <OperatorNavContextProvider value={ctx}>
        <SidebarEditor />
      </OperatorNavContextProvider>
    </AppQueryProviders>,
  );
}

/** The refused PATCH has gone out and every handler (the screen's and the app-wide one) has had its turn. */
async function settled() {
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(toasts().length).toBeGreaterThan(0));
  await new Promise((r) => setTimeout(r, 50));
}

async function clickUndo() {
  const undo = await screen.findByRole("button", { name: "Undo last change" });
  await waitFor(() => expect(undo).toBeEnabled());
  fireEvent.click(undo);
}
async function clickSave() {
  fireEvent.click(await screen.findByRole("button", { name: "Move Customers up" }));
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
}

describe("the menu editor with the app-wide mutation error handler", () => {
  it.each([
    ["409 NAV_LAYOUT_CHANGED", 409, "NAV_LAYOUT_CHANGED", NAV_CHANGED],
    ["409 CONCURRENT_UPDATE", 409, "CONCURRENT_UPDATE", BUSY],
    ["a 500", 500, undefined, UNDO_FAILED],
  ])(
    "a refused Undo (%s) shows one toast, the screen's own line",
    async (_n, status, code, line) => {
      renderApp();
      refuse(status, code);
      await clickUndo();
      await settled();
      expect(toasts()).toEqual([line]);
      expect(screen.queryByText(/server words/)).toBeNull();
    },
  );

  it.each([
    ["409 CONCURRENT_UPDATE", 409, "CONCURRENT_UPDATE", BUSY],
    ["a 500", 500, undefined, SAVE_FAILED],
    ["a 403", 403, undefined, SAVE_FAILED],
  ])(
    "a refused Save (%s) shows one toast, the screen's own line",
    async (_n, status, code, line) => {
      renderApp();
      refuse(status, code);
      await clickSave();
      await settled();
      expect(toasts()).toEqual([line]);
      expect(screen.queryByText(/server words/)).toBeNull();
    },
  );
});
