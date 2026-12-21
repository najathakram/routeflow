import * as React from "react";
import { useQuery, type QueryClient } from "@tanstack/react-query";
import { act, renderWithProviders, screen, within } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import { seedSession } from "@/test-utils/session";
import { ReadOnlyGateProvider } from "@/lib/read-only-gate";
import { FollowUpView } from "./follow-up-view";

/** W-2443 / W-2444: follow-up list polish (summary beside the error, busy Retry, one sheet at a time, menu colour, Later words). */
const mockToast = jest.fn();
const mockRefetch = jest.fn();
let mockQuery = "";
let mockLoading = false;
let mockError = false;
let mockFetching = false;
let mockNoListData = false;
let mockRows: unknown[] = [];
let mockTotal = 0;
let mockWorklist: { rows: unknown[]; batch: number; hasMore: boolean } = {
  rows: [],
  batch: 10,
  hasMore: false,
};
let mockWorklistImpl: (() => unknown) | null = null;

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/invoices",
  useSearchParams: () => new URLSearchParams(mockQuery),
}));
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useInvoices: () => ({
    data: mockNoListData
      ? undefined
      : { data: mockRows, meta: { total: mockTotal, page: 1, limit: 10, totalPages: 1 } },
    isLoading: mockLoading,
    isError: mockError,
    isFetching: mockFetching,
    refetch: mockRefetch,
  }),
  useInvoicePayments: () => ({ data: { data: [], meta: { total: 0 } }, isLoading: false }),
  useSendInvoiceReminder: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/follow-up", () => ({
  useFollowUpWorklist: () =>
    mockWorklistImpl
      ? mockWorklistImpl()
      : {
          data: mockWorklist,
          isLoading: mockLoading,
          isError: mockError,
          isFetching: mockFetching,
          refetch: mockRefetch,
        },
  useRecordPromise: () => ({ mutate: jest.fn(), isPending: false }),
  useClearPromise: () => ({ mutate: jest.fn(), isPending: false }),
  useOpenDispute: () => ({ mutate: jest.fn(), isPending: false }),
  useResolveDispute: () => ({ mutate: jest.fn(), isPending: false }),
  useSetCollector: () => ({ mutate: jest.fn(), isPending: false }),
  useFollowUpAnswer: () => ({ mutate: jest.fn(), isPending: false }),
  useBringBack: () => ({ mutateAsync: jest.fn() }),
  useLogContact: jest.requireActual("@/lib/api/follow-up").useLogContact,
  useFreshLastContact: jest.requireActual("@/lib/api/follow-up").useFreshLastContact,
  useContactHistory: jest.requireActual("@/lib/api/follow-up").useContactHistory,
}));
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => [],
}));
jest.mock("@/lib/api/users", () => ({
  ...jest.requireActual("@/lib/api/users"),
  useAllUsers: () => ({ data: [] }),
}));
jest.mock("@/lib/api/customers", () => ({
  ...jest.requireActual("@/lib/api/customers"),
  useCustomerAdvanceHistory: () => ({ data: [], isLoading: false }),
}));
jest.mock("@/lib/tenant-timezone", () => ({
  ...jest.requireActual("@/lib/tenant-timezone"),
  useTenantToday: () => "2026-12-05",
  useTenantTimeZone: () => "UTC",
}));
jest.mock("@/components/CustomerRecordPaymentModal", () => ({
  CustomerRecordPaymentModal: () => <div role="dialog">Record payment dialog</div>,
}));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));

const wl = (id: string, customerId = "c1") => ({
  invoiceId: id,
  invoiceNumber: `INV-${id}`,
  customerId,
  customerName: `Customer ${customerId}`,
  dueDate: "2026-11-25",
  balanceDue: 60,
  pendingAmount: 0,
  daysOverdue: 10,
  promise: null,
  dispute: null,
});
const invoice = (id: string) => ({
  id,
  invoiceNumber: `INV-${id}`,
  status: "SENT",
  dueDate: "2026-12-20",
  balanceDue: "60",
  pendingAmount: "0",
  customer: { id: "c1", businessName: "Customer c1" },
});

beforeEach(() => {
  mockToast.mockClear();
  mockRefetch.mockClear();
  localStorage.clear();
  seedSession("OPERATOR");
  mockQuery = "";
  mockLoading = false;
  mockError = false;
  mockFetching = false;
  mockNoListData = false;
  mockRows = [];
  mockTotal = 0;
  mockWorklistImpl = null;
  mockWorklist = { rows: [wl("a"), wl("b", "c2")], batch: 10, hasMore: false };
});
afterEach(() => seedSession(null));

const ALL_SUMMARY = /^All( \d+)?$/;

describe("1. the summary beside the load error", () => {
  it.each([
    ["worklist lens", ""],
    ["list lens", "lens=to-collect"],
  ])("%s: no summary text while the error box shows", async (_n, query) => {
    mockQuery = query;
    mockRows = [invoice("a")];
    mockTotal = 5;
    mockWorklist = { rows: [wl("a")], batch: 10, hasMore: true };
    const { rerender } = renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    await userEvent.setup().click(screen.getByRole("button", { name: /^Show all/ }));
    expect(screen.getByText(ALL_SUMMARY)).toBeTruthy();
    mockError = true;
    mockRows = [];
    mockTotal = 0;
    mockWorklist = { rows: [], batch: 10, hasMore: false };
    rerender(<FollowUpView onExit={jest.fn()} />);
    expect(screen.getByText("Couldn't load the follow up list.")).toBeTruthy();
    expect(screen.queryByText(ALL_SUMMARY)).toBeNull();
    expect(screen.queryByText(/^Today's/)).toBeNull();
  });

  it("the default summary is hidden too", () => {
    mockError = true;
    mockWorklist = { rows: [], batch: 10, hasMore: false };
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    expect(screen.queryByText(/^Today's/)).toBeNull();
  });

  it("a list lens that has not loaded never claims a count", async () => {
    mockQuery = "lens=to-collect";
    mockRows = [invoice("a")];
    mockTotal = 5;
    const { rerender } = renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    await userEvent.setup().click(screen.getByRole("button", { name: /^Show all/ }));
    mockNoListData = true;
    mockLoading = true;
    rerender(<FollowUpView onExit={jest.fn()} />);
    expect(screen.queryByText("All 0")).toBeNull();
    expect(screen.getByText("All")).toBeTruthy();
  });

  it("a failed background refetch with rows on screen keeps the summary", () => {
    mockError = true;
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    expect(screen.getByText("Today's 10")).toBeTruthy();
  });
});

describe("2. Retry looks busy (real QueryClient, real useQuery)", () => {
  const deferred = () => {
    let resolve!: (v: unknown) => void;
    const promise = new Promise((r) => (resolve = r));
    return { promise, resolve };
  };
  const useRealWorklist = (fn: () => Promise<unknown>) => () =>
    // eslint-disable-next-line react-hooks/rules-of-hooks
    useQuery({ queryKey: ["w2443"], queryFn: fn, retry: false });
  const empty = { rows: [], batch: 10, hasMore: false };

  it("failed with no data: refetching resets it to pending, so the skeleton replaces the error box", async () => {
    const second = deferred();
    const fn = jest
      .fn<Promise<unknown>, []>()
      .mockRejectedValueOnce(new Error("down"))
      .mockReturnValueOnce(second.promise);
    mockWorklistImpl = useRealWorklist(fn);
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    const retry = await screen.findByRole("button", { name: "Retry" });
    await userEvent.setup().click(retry);
    expect(screen.getByRole("list", { name: "Loading follow up" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    await act(async () => second.resolve(empty));
    expect(await screen.findByText("Nothing to follow up here.")).toBeTruthy();
  });

  it("an empty list cached, then a refetch that failed: the box stays and Retry is disabled and busy while refetching", async () => {
    const third = deferred();
    const fn = jest
      .fn<Promise<unknown>, []>()
      .mockResolvedValueOnce(empty)
      .mockRejectedValueOnce(new Error("down"))
      .mockReturnValueOnce(third.promise);
    mockWorklistImpl = useRealWorklist(fn);
    const { queryClient } = renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    expect(await screen.findByText("Nothing to follow up here.")).toBeTruthy();
    await act(async () => {
      await (queryClient as QueryClient).refetchQueries({ queryKey: ["w2443"] });
    });
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect((retry as HTMLButtonElement).disabled).toBe(false);
    expect(retry.getAttribute("aria-busy")).toBe("false");
    await userEvent.setup().click(retry);
    const busy = screen.getByRole("button", { name: "Retry" }) as HTMLButtonElement;
    expect(busy.disabled).toBe(true);
    expect(busy.getAttribute("aria-busy")).toBe("true");
    expect(screen.getByText("Couldn't load the follow up list.")).toBeTruthy();
    await act(async () => third.resolve(empty));
  });

  it("the list lens passes its own query's isFetching", () => {
    mockQuery = "lens=to-collect";
    mockError = true;
    mockFetching = true;
    mockNoListData = true;
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    const retry = screen.getByRole("button", { name: "Retry" }) as HTMLButtonElement;
    expect(retry.disabled).toBe(true);
    expect(retry.getAttribute("aria-busy")).toBe("true");
  });
});

describe("3. one sheet at a time", () => {
  const phoneMatchMedia = () =>
    jest.fn().mockImplementation((q: string) => ({
      matches: q === "(max-width: 767px)",
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    }));
  const answerBtn = (n: string, i = 0) =>
    screen.getAllByRole("button", { name: `Answer for INV-${n}` })[i];
  const choose = async (
    user: ReturnType<typeof userEvent.setup>,
    n: string,
    item: string,
    i = 0,
  ) => {
    await user.click(answerBtn(n, i));
    await user.click(screen.getByRole("menuitem", { name: item }));
  };
  const blocked = (n: string) => ({
    title: `Save or cancel your note for INV-${n} first.`,
    variant: "error",
  });

  describe.each([
    ["from md up", false],
    ["on a phone", true],
  ])("%s", (_w, phone) => {
    beforeEach(() => {
      if (phone)
        Object.defineProperty(window, "matchMedia", {
          value: phoneMatchMedia(),
          configurable: true,
          writable: true,
        });
    });
    afterEach(() => {
      // @ts-expect-error jsdom has no matchMedia by default
      delete window.matchMedia;
    });

    it("a second row opens with an empty note: the first sheet closes and focus ends in the new one", async () => {
      const user = userEvent.setup();
      renderWithProviders(<FollowUpView onExit={jest.fn()} />);
      await choose(user, "a", "Review later");
      await choose(user, "b", "Not received");
      const dialogs = screen.getAllByRole("dialog");
      expect(dialogs).toHaveLength(1);
      expect(within(dialogs[0]).getByText(/INV-b/)).toBeTruthy();
      expect(dialogs[0].contains(document.activeElement)).toBe(true);
      expect(mockToast).not.toHaveBeenCalled();
    });

    it("spaces only count as empty", async () => {
      const user = userEvent.setup();
      renderWithProviders(<FollowUpView onExit={jest.fn()} />);
      await choose(user, "a", "Review later");
      await user.type(screen.getByLabelText("Note"), "   ");
      await choose(user, "b", "Review later");
      expect(screen.getAllByRole("dialog")).toHaveLength(1);
      expect(within(screen.getByRole("dialog")).getByText(/INV-b/)).toBeTruthy();
      expect(mockToast).not.toHaveBeenCalled();
    });

    it("a typed note blocks a second row: toast, focus in the note, nothing lost", async () => {
      const user = userEvent.setup();
      renderWithProviders(<FollowUpView onExit={jest.fn()} />);
      await choose(user, "a", "Review later");
      await user.type(screen.getByLabelText("Note"), "call back");
      await choose(user, "b", "Review later");
      expect(mockToast).toHaveBeenCalledWith(expect.objectContaining(blocked("a")));
      expect(screen.getAllByRole("dialog")).toHaveLength(1);
      expect(within(screen.getByRole("dialog")).getByText(/INV-a/)).toBeTruthy();
      const note = screen.getByLabelText("Note") as HTMLTextAreaElement;
      expect(note.value).toBe("call back");
      expect(document.activeElement).toBe(note);
      expect(screen.queryByRole("menu")).toBeNull();
    });

    it("choosing again on the same row with a typed note keeps the sheet and the note", async () => {
      const user = userEvent.setup();
      renderWithProviders(<FollowUpView onExit={jest.fn()} />);
      await choose(user, "a", "Review later");
      await user.type(screen.getByLabelText("Note"), "call back");
      await choose(user, "a", "Not received");
      expect(mockToast).toHaveBeenCalledWith(expect.objectContaining(blocked("a")));
      expect(screen.getAllByRole("dialog")).toHaveLength(1);
      expect(
        within(screen.getByRole("dialog")).getByRole("group", { name: "Review this again on" }),
      ).toBeTruthy();
      const note = screen.getByLabelText("Note") as HTMLTextAreaElement;
      expect(note.value).toBe("call back");
      expect(document.activeElement).toBe(note);
    });

    it("switching sheets on the same row starts fresh with the new sheet's default", async () => {
      const user = userEvent.setup();
      renderWithProviders(<FollowUpView onExit={jest.fn()} />);
      await choose(user, "a", "Review later");
      expect((screen.getByRole("radio", { name: /Tomorrow/ }) as HTMLInputElement).checked).toBe(
        true,
      );
      await choose(user, "a", "Not received");
      expect(screen.getAllByRole("dialog")).toHaveLength(1);
      expect(
        (screen.getByRole("radio", { name: "No date, keep it on the list" }) as HTMLInputElement)
          .checked,
      ).toBe(true);
      expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);
    });
  });

  it("the desktop table and the phone list share the one open sheet", async () => {
    const user = userEvent.setup();
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    await choose(user, "a", "Review later", 0);
    await user.type(screen.getByLabelText("Note"), "call back");
    await choose(user, "b", "Review later", 1);
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining(blocked("a")));
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
  });

  it("Cancel still closes the sheet and focuses Answer, and then another row opens freely", async () => {
    const user = userEvent.setup();
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    await choose(user, "a", "Review later");
    await user.type(screen.getByLabelText("Note"), "x");
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    expect(document.activeElement).toBe(answerBtn("a"));
    await choose(user, "b", "Review later");
    expect(within(screen.getByRole("dialog")).getByText(/INV-b/)).toBeTruthy();
    expect(mockToast).not.toHaveBeenCalled();
  });
});

describe("3b. toast name and focus after closing another sheet", () => {
  it("names the open invoice when it has no number", async () => {
    mockWorklist = {
      rows: [{ ...wl("a"), invoiceNumber: null }, wl("b", "c2")],
      batch: 10,
      hasMore: false,
    };
    const user = userEvent.setup();
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    await user.click(screen.getAllByRole("button", { name: /^Answer for/ })[0]);
    await user.click(screen.getByRole("menuitem", { name: "Review later" }));
    await user.type(screen.getByLabelText("Note"), "call back");
    await user.click(screen.getAllByRole("button", { name: "Answer for INV-b" })[0]);
    await user.click(screen.getByRole("menuitem", { name: "Review later" }));
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Save or cancel your note for the open invoice first." }),
    );
  });

  it("a payment choice on another row leaves focus on that row's Answer button", async () => {
    const user = userEvent.setup();
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    await user.click(screen.getAllByRole("button", { name: "Answer for INV-a" })[0]);
    await user.click(screen.getByRole("menuitem", { name: "Review later" }));
    const b = screen.getAllByRole("button", { name: "Answer for INV-b" })[0];
    await user.click(b);
    await user.click(screen.getByRole("menuitem", { name: "Received" }));
    expect(screen.queryByText("Review later · INV-a")).toBeNull();
    expect(document.activeElement).toBe(b);
  });
});

describe("4. Answer menu items", () => {
  const items = [
    "Received",
    "Partially received",
    "Not received",
    "Already recorded",
    "Review later",
  ];
  it("all five use the shared menu colour", async () => {
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    await userEvent.setup().click(screen.getAllByRole("button", { name: "Answer for INV-a" })[0]);
    for (const n of items) {
      const cls = screen.getByRole("menuitem", { name: n }).className;
      expect(cls).toContain("text-navy");
      expect(cls).not.toContain("text-ink-500");
    }
  });

  it("read-only items stay disabled and dimmed", async () => {
    renderWithProviders(
      <ReadOnlyGateProvider view={{ status: "READ_ONLY" } as never}>
        <FollowUpView onExit={jest.fn()} />
      </ReadOnlyGateProvider>,
    );
    await userEvent.setup().click(screen.getAllByRole("button", { name: "Answer for INV-a" })[0]);
    for (const n of ["Received", "Partially received", "Not received", "Review later"]) {
      const b = screen.getByRole("menuitem", { name: n }) as HTMLButtonElement;
      expect(b.disabled).toBe(true);
      expect(b.className).toContain("text-navy");
      expect(b.className).toContain("disabled:opacity-50");
    }
  });
});

describe("5. empty Later view", () => {
  const hint = "To hold an invoice, choose Answer, then Review later.";
  it("explains how to hold an invoice, on Later only", () => {
    mockQuery = "lens=later";
    mockWorklist = { rows: [], batch: 10, hasMore: false };
    const { unmount } = renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    expect(screen.getByText("Nothing is on hold.")).toBeTruthy();
    expect(screen.getByText(hint)).toBeTruthy();
    unmount();
    mockQuery = "lens=promised";
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    expect(screen.queryByText(hint)).toBeNull();
  });
});

describe("6. no Today's batch on Later", () => {
  it("reads Show, not On hold, and Show fewer after Show all; other lenses keep their words", async () => {
    mockQuery = "lens=later";
    mockWorklist = { rows: [wl("a")], batch: 10, hasMore: true };
    const user = userEvent.setup();
    const { unmount } = renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    expect(screen.getByText("Show")).toBeTruthy();
    expect(screen.queryByText("On hold")).toBeNull();
    expect(screen.queryByText(/Today's/)).toBeNull();
    await user.click(screen.getByRole("button", { name: /^Show all/ }));
    expect(screen.getByText("Show")).toBeTruthy();
    expect(screen.queryByText("On hold")).toBeNull();
    expect(screen.queryByText(/^All/, { selector: "span" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Back to today/ })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Show fewer" }));
    expect(screen.getByRole("button", { name: /^Show all/ })).toBeTruthy();
    unmount();
    mockQuery = "lens=overdue";
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    await user.click(screen.getByRole("button", { name: /^Show all/ }));
    expect(screen.getByRole("button", { name: "Back to today's batch" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Show fewer" })).toBeNull();
  });
});

describe("7. one title and button pattern", () => {
  const open = async (item: string) => {
    const user = userEvent.setup();
    renderWithProviders(<FollowUpView onExit={jest.fn()} />);
    await user.click(screen.getAllByRole("button", { name: "Answer for INV-a" })[0]);
    await user.click(screen.getByRole("menuitem", { name: item }));
    return user;
  };

  it.each([
    ["Review later", "Review later · INV-a", "Review this again on"],
    ["Not received", "Not received · INV-a", "Check again on"],
  ])(
    "%s: the title is the choice plus the invoice, the question is the group's legend",
    async (item, title, question) => {
      await open(item);
      const dialog = screen.getByRole("dialog", { name: title });
      expect(within(dialog).getByRole("heading", { name: title })).toBeTruthy();
      const group = within(dialog).getByRole("group", { name: question });
      expect(group.tagName).toBe("FIELDSET");
      expect(within(group).getAllByRole("radio").length).toBeGreaterThan(1);
      expect(within(dialog).getByText(question).tagName).toBe("LEGEND");
    },
  );

  it.each(["Review later", "Not received"])(
    "%s: the main button reads Save, and Hide until then once a date is picked",
    async (item) => {
      const user = await open(item);
      const dialog = screen.getByRole("dialog");
      const noDate = within(dialog).queryByRole("radio", { name: "No date, keep it on the list" });
      if (noDate) {
        expect(within(dialog).getByRole("button", { name: "Save" })).toBeTruthy();
        await user.click(within(dialog).getByRole("radio", { name: /Tomorrow/ }));
      }
      expect(within(dialog).getByRole("button", { name: "Hide until then" })).toBeTruthy();
      expect(within(dialog).queryByRole("button", { name: "Save" })).toBeNull();
      if (noDate) {
        await user.click(noDate);
        expect(within(dialog).getByRole("button", { name: "Save" })).toBeTruthy();
      }
    },
  );
});
