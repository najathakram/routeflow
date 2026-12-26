/** W-3064: the list shows the day its From / To filter finds an estimate under. */
import {
  act,
  createTestQueryClient,
  fireEvent,
  renderWithProviders,
  screen,
} from "@/test-utils/render";
import { defaultIssueDate } from "./estimate-date-defaults";
import { CreateEstimateModal } from "./EstimateFormModal";
import EstimatesPage from "./page";

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/estimates",
}));
const estimate = (estimateNumber: string, issueDate: string | null) => ({
  id: estimateNumber,
  estimateNumber,
  status: "DRAFT",
  total: 10,
  items: [],
  customer: { id: "c1", businessName: "Acme" },
  issueDate,
  createdAt: "2026-12-25T02:00:00.000Z", // 8 PM on the 24th in Chicago
});
jest.mock("@/lib/api/estimates", () => ({
  ...jest.requireActual("@/lib/api/estimates"),
  useEstimates: () => ({
    data: {
      data: [estimate("EST-1", null), estimate("EST-2", "2026-12-20T00:00:00.000Z")],
      meta: { total: 2, page: 1, limit: 20, totalPages: 1 },
    },
    isLoading: false,
    isError: false,
  }),
}));

it("no date of its own: the business's day it was made; else its own date", () => {
  const qc = createTestQueryClient();
  qc.setQueryData(["settings"], { timezone: "America/Chicago" });
  renderWithProviders(<EstimatesPage />, { queryClient: qc });
  expect(screen.getByText("EST-1").closest("tr")).toHaveTextContent("Dec 24, 2026");
  expect(screen.getByText("EST-2").closest("tr")).toHaveTextContent("Dec 20, 2026");
});

describe("W-3230: a new estimate starts on the business's day", () => {
  afterEach(() => jest.useRealTimers());

  const open = (at: string, zone?: string, draft?: { issueDate: string }) => {
    jest.useFakeTimers({ now: new Date(at) });
    const qc = createTestQueryClient();
    const arrive = (timezone: string) =>
      act(() => {
        qc.setQueryData(["settings"], { timezone });
        jest.advanceTimersByTime(1); // the query tells the page on a timer
      });
    if (zone) qc.setQueryData(["settings"], { timezone: zone });
    if (draft) {
      const saved = { ...estimate("EST-3", draft.issueDate), expiresAt: "2027-01-05" } as any;
      renderWithProviders(
        <CreateEstimateModal isOpen onClose={jest.fn()} onSuccess={jest.fn()} estimate={saved} />,
        {
          queryClient: qc,
        },
      );
    } else {
      renderWithProviders(<EstimatesPage />, { queryClient: qc });
      fireEvent.click(screen.getAllByRole("button", { name: "New estimate" })[0]);
    }
    const boxes = screen
      .getByRole("dialog")
      .querySelectorAll<HTMLInputElement>('input[type="date"]');
    return {
      arrive,
      type: (box: 0 | 1, value: string) => fireEvent.change(boxes[box], { target: { value } }),
      dates: () => [boxes[0].value, boxes[1].value],
    };
  };
  // the first and last zones are never on one day, so no computer agrees with both
  const NOON = "2026-12-24T10:30:00.000Z";

  it.each([
    ["Pacific/Kiritimati", "2026-12-25", "2027-01-24"],
    ["Pacific/Pago_Pago", "2026-12-23", "2027-01-22"],
  ])("%s, known when the form opens", (zone, issue, expiry) => {
    expect(open(NOON, zone).dates()).toEqual([issue, expiry]);
  });

  it.each([
    ["Pacific/Kiritimati", "2026-12-25", "2027-01-24"],
    ["Pacific/Pago_Pago", "2026-12-23", "2027-01-22"],
  ])("%s, arriving while the form is open", (zone, issue, expiry) => {
    const form = open(NOON);
    form.arrive(zone);
    expect(form.dates()).toEqual([issue, expiry]);
  });

  it("a date the person typed stays when the zone arrives", () => {
    const issue = open(NOON);
    issue.type(0, "2026-12-20");
    issue.arrive("Pacific/Kiritimati");
    expect(issue.dates()[0]).toBe("2026-12-20");
  });

  it("typing the very date that was filled in counts as typed", () => {
    const issue = open(NOON);
    const [today, expiry] = issue.dates();
    issue.type(0, "2026-12-20");
    issue.type(0, today);
    issue.arrive("Pacific/Kiritimati");
    expect(issue.dates()).toEqual([today, expiry]);
  });

  it("a date typed in a form that was closed again doesn't hold the next one back", () => {
    const form = open(NOON);
    form.type(0, "2026-12-20");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getAllByRole("button", { name: "New estimate" })[0]);
    form.arrive("Pacific/Kiritimati");
    const boxes = screen
      .getByRole("dialog")
      .querySelectorAll<HTMLInputElement>('input[type="date"]');
    expect([boxes[0].value, boxes[1].value]).toEqual(["2026-12-25", "2027-01-24"]);
  });

  it("typing the filled-in expiry date keeps it, the issue date still moves", () => {
    const form = open(NOON);
    const [, expiry] = form.dates();
    form.type(1, "2027-02-01");
    form.type(1, expiry);
    form.arrive("Pacific/Kiritimati");
    expect(form.dates()).toEqual(["2026-12-25", expiry]);
  });

  it("a saved draft keeps its own dates, also when they are the computer's today", () => {
    jest.useFakeTimers({ now: new Date(NOON) });
    const draft = { issueDate: defaultIssueDate() };
    const form = open(NOON, undefined, draft);
    form.arrive("Pacific/Kiritimati");
    expect(form.dates()).toEqual([draft.issueDate, "2027-01-05"]);
  });

  it("a typed valid-until date stays, the issue date still moves", () => {
    const form = open(NOON);
    form.type(1, "2027-02-01");
    form.arrive("Pacific/Kiritimati");
    expect(form.dates()).toEqual(["2026-12-25", "2027-02-01"]);
  });
});
