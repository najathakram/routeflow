import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, within } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import ReturnDetailPage from "./page";
import type { Return } from "@/lib/api/returns";

/**
 * REG-B1: the return's status actions (approve, reject, in transit, receive, resolve) are staff-only in the API;
 * a CUSTOMER sees none of them but keeps Cancel Return. Harness as page.test.tsx plus a seeded session.
 */
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "ret-1" }),
}));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { get: jest.fn().mockResolvedValue({ data: {} }) },
}));

let mockReturn: Return | undefined;
let mockAnswer: string | undefined;
jest.mock("@/lib/api/returns", () => ({
  useReturn: () => ({ data: mockReturn, isLoading: false, isError: false }),
  useApproveReturn: () => ({ mutate: jest.fn(), isPending: false }),
  useRejectReturn: () => ({ mutate: jest.fn(), isPending: false }),
  useMarkReturnInTransit: () => ({ mutate: jest.fn(), isPending: false }),
  useMarkReturnReceived: () => ({ mutate: jest.fn(), isPending: false }),
  useProcessRefund: () => ({ mutate: jest.fn(), isPending: false }),
  useCancelReturn: () => ({
    mutate: (id: string, o: { onSuccess: (res: unknown) => void }) =>
      o.onSuccess({ id, status: mockAnswer }),
    isPending: false,
  }),
}));

const baseReturn = {
  id: "ret-1",
  returnNumber: "R-100",
  customerId: "c1",
  orderId: "o1",
  reason: "DAMAGED",
  notes: "",
  items: [],
  kind: "STANDARD",
  createdAt: "2026-09-01T00:00:00.000Z",
  updatedAt: "2026-09-01T00:00:00.000Z",
} as unknown as Return;

/** One staff action per status it appears in (button accessible names in page.tsx). */
const STAFF_ACTIONS: { status: string; label: string; name: RegExp }[] = [
  { status: "PENDING", label: "Approve", name: /^Approve$/ },
  { status: "PENDING", label: "Reject", name: /^Reject$/ },
  { status: "APPROVED", label: "Mark In Transit", name: /^Mark In Transit$/ },
  { status: "APPROVED", label: "Resolve without receiving", name: /^Resolve without receiving$/ },
  { status: "IN_TRANSIT", label: "Mark Received", name: /^Mark Received$/ },
  { status: "RECEIVED", label: "Resolve Return", name: /^Resolve Return$/ },
];

const countOf = (name: RegExp) => screen.queryAllByRole("button", { name }).length;

afterEach(() => seedSession(null));

describe("REG-B1 return detail by role", () => {
  it.each(STAFF_ACTIONS)(
    "REG-B1 a CUSTOMER sees no $label on a $status return",
    ({ status, label, name }) => {
      seedSession("CUSTOMER");
      mockReturn = { ...baseReturn, status } as Return;
      renderWithProviders(<ReturnDetailPage />);
      expect({ label, count: countOf(name) }).toEqual({ label, count: 0 });
    },
  );

  it("REG-B1 a CUSTOMER still sees Cancel Return on a received return", () => {
    seedSession("CUSTOMER");
    mockReturn = { ...baseReturn, status: "RECEIVED" } as Return;
    renderWithProviders(<ReturnDetailPage />);
    expect({ label: "Cancel Return", count: countOf(/^Cancel Return$/) }).toEqual({
      label: "Cancel Return",
      count: 1,
    });
  });

  // W-3447: on a received return the customer's press asks the office; the answer decides what the page says.
  const WILL_CANCEL = "Return R-100 will be marked as cancelled. This action cannot be undone.";
  const ASK =
    "The office has already received these goods, so only they can cancel this return. Ask them?";
  const STOCK_GOES_OUT =
    " What this return put into stock goes out again. If the goods stay with you, use Resolve Return.";
  const ASKED = "Your return wasn't cancelled, because the office has already received the goods.";
  it.each([
    ["CUSTOMER", "PENDING", "CANCELLED", WILL_CANCEL, "Cancel Return", "Return cancelled"],
    ["CUSTOMER", "IN_TRANSIT", "CANCELLED", WILL_CANCEL, "Cancel Return", "Return cancelled"],
    ["CUSTOMER", "RECEIVED", "RECEIVED", ASK, "Ask the office", ASKED],
    // The office received it after this page was opened.
    ["CUSTOMER", "IN_TRANSIT", "RECEIVED", WILL_CANCEL, "Cancel Return", ASKED],
    ["OPERATOR", "IN_TRANSIT", "CANCELLED", WILL_CANCEL, "Cancel Return", "Return cancelled"],
    [
      "OPERATOR",
      "RECEIVED",
      "CANCELLED",
      WILL_CANCEL + STOCK_GOES_OUT,
      "Cancel Return",
      "Return cancelled",
    ],
  ] as const)(
    "W-3447 %s cancels a return at %s, answer %s",
    async (role, status, answer, words, button, said) => {
      seedSession(role);
      mockAnswer = answer;
      mockReturn = { ...baseReturn, status } as Return;
      const user = userEvent.setup();
      renderWithProviders(<ReturnDetailPage />);
      await user.click(await screen.findByRole("button", { name: "Cancel Return" }));
      const dialog = within(await screen.findByRole("dialog"));
      expect(dialog.getAllByText(words).length).toBeGreaterThan(0);
      const press = dialog.getByRole("button", { name: button });
      const asks = button === "Ask the office";
      expect(dialog.getByRole("button", { name: asks ? "Not now" : "Cancel" })).toBeVisible();
      expect(press.className.includes("bg-danger")).toBe(!asks);
      await user.click(press);
      expect((await screen.findAllByText(said)).length).toBeGreaterThan(0);
      if (said === ASKED) {
        expect(screen.getAllByText("The office can see that you asked.").length).toBeGreaterThan(0);
        expect(screen.queryByText("Return cancelled")).toBeNull();
      }
      expect(screen.queryByRole("dialog")).toBeNull();
    },
  );

  it.each(STAFF_ACTIONS)(
    "REG-B1 an OPERATOR twin sees $label on a $status return",
    ({ status, label, name }) => {
      seedSession("OPERATOR");
      mockReturn = { ...baseReturn, status } as Return;
      renderWithProviders(<ReturnDetailPage />);
      expect({ label, count: countOf(name) >= 1 }).toEqual({ label, count: true });
    },
  );

  // A held INLINE return (RECEIVED, held, no credit note) waits for staff approval: HeldReturnActions.
  const held = () =>
    ({
      ...baseReturn,
      kind: "INLINE",
      status: "RECEIVED",
      holdReason: "DRIVER_CAP",
    }) as unknown as Return;

  it("REG-B1 a CUSTOMER on their own held inline return sees no Approve or Reject", () => {
    seedSession("CUSTOMER");
    mockReturn = held();
    renderWithProviders(<ReturnDetailPage />);
    for (const [label, name] of [
      ["Approve (held)", /^Approve$/],
      ["Reject (held)", /^Reject$/],
    ] as const) {
      expect({ label, count: countOf(name) }).toEqual({ label, count: 0 });
    }
  });

  it("REG-B1 an OPERATOR twin sees Approve on a held inline return", () => {
    seedSession("OPERATOR");
    mockReturn = held();
    renderWithProviders(<ReturnDetailPage />);
    expect({ label: "Approve (held)", count: countOf(/^Approve$/) >= 1 }).toEqual({
      label: "Approve (held)",
      count: true,
    });
  });
});
