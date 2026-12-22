import * as React from "react";
import userEvent from "@testing-library/user-event";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import { CreditBackButton } from "./CreditBackButton";

const mockGet = jest.fn();
const mockPost = jest.fn();
let mockRole = "OPERATOR";
let mockDenied: string[] = [];
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { get: (...a: unknown[]) => mockGet(...a), post: (...a: unknown[]) => mockPost(...a) },
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useOptionalAuth: () => ({ user: { id: "u1", role: mockRole } }),
}));
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => mockDenied,
}));

const invoice = {
  id: "inv-1",
  customerId: "c1",
  customer: { businessName: "Acme Foods" },
  payments: [{ id: "p1" }, { id: "p2" }],
};
const adv = (id: string, balance: number, sourcePaymentId: string, amount = balance) => ({
  id,
  amount,
  balance,
  sourcePaymentId,
});
let rows: ReturnType<typeof adv>[] = [];
const remember = (amount = 30) =>
  sessionStorage.setItem(
    "rf:credit-back:inv-1",
    JSON.stringify({ customerId: "c1", before: ["old"], amount }),
  );
const show = () => renderWithProviders(<CreditBackButton invoice={invoice} />);
/** The advances read has answered AND the screen has caught up with it: only then does "no button" mean anything. */
const settled = async ({ queryClient }: ReturnType<typeof show>) => {
  const key = ["customers", "c1", "advance-payments"];
  await waitFor(() => {
    const state = queryClient.getQueryState(key);
    expect(state?.status).not.toBe("pending");
    expect(state?.fetchStatus).toBe("idle");
  });
  await act(() => new Promise((done) => setTimeout(done, 0)));
};
const give = (sum: string) => screen.findByRole("button", { name: `Give back ${sum}` });
const payInCash = () => {
  fireEvent.change(screen.getByLabelText("Pay by"), { target: { value: "CASH" } });
  const pay = screen.getByRole("button", { name: /^Refund/ });
  fireEvent.click(pay);
  fireEvent.click(pay);
};

describe("CreditBackButton (W-2603)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    sessionStorage.clear();
    mockRole = "OPERATOR";
    mockDenied = [];
    rows = [adv("old", 50, "p1"), adv("new", 30, "p1")];
    mockGet.mockImplementation(async () => ({ data: rows }));
    mockPost.mockImplementation(async (_u: string, body: { sourceId: string }) => {
      rows = rows.map((r) => (r.id === body.sourceId ? { ...r, balance: 0 } : r));
      return { data: {} };
    });
  });

  it("offers this save's 30.00, pays it once on a double tap, then is gone", async () => {
    remember();
    show();
    fireEvent.click(await give("$30.00"));
    payInCash();
    await waitFor(() => expect(screen.queryByRole("button", { name: /give back/i })).toBeNull());
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockPost.mock.calls[0][0]).toBe("/refunds");
    expect(mockPost.mock.calls[0][1]).toEqual({
      sourceKind: "ADVANCE",
      sourceId: "new",
      customerId: "c1",
      amount: 30,
      tender: "CASH",
    });
  });

  it.each(["Cancel", "Escape"])("%s hands focus back to the Give back button", async (how) => {
    remember();
    show();
    const user = userEvent.setup();
    const button = await give("$30.00");
    await user.click(button);
    if (how === "Escape") await user.keyboard("{Escape}");
    else await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(button).toHaveFocus());
  });

  it("shows two payments' sources one after the other", async () => {
    rows = [adv("a", 20, "p1"), adv("b", 10, "p2")];
    remember();
    show();
    fireEvent.click(await give("$20.00"));
    payInCash();
    expect(await give("$10.00")).toHaveClass("w-full", "h-11");
  });

  it("is still there after a reload in the same tab", async () => {
    remember();
    show().unmount();
    show();
    expect(await give("$30.00")).toBeInTheDocument();
  });

  it("shows nothing when the credit went back to a memo (no new advance)", async () => {
    rows = [adv("old", 50, "p1")];
    remember();
    await settled(show());
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("offers nothing once mine is paid out and only a colleague's later 20.00 is left", async () => {
    rows = [adv("mine", 0, "p1", 30), adv("theirs", 20, "p1")];
    remember();
    await settled(show());
    expect(screen.queryByRole("button")).toBeNull();
  });

  it.each([
    ["no refund right", () => (mockRole = "DRIVER")],
    ["Finance switched off", () => (mockDenied = ["FINANCE"])],
    ["no save made credit", () => sessionStorage.clear()],
  ])("reads and shows nothing: %s", (_name, arrange) => {
    remember();
    arrange();
    const { container } = show();
    expect(container).not.toHaveTextContent(/give back|error/i);
    expect(mockGet).not.toHaveBeenCalled();
  });

  it("shows no button and no error when the advances can't be read", async () => {
    mockGet.mockRejectedValue(Object.assign(new Error("x"), { response: { status: 403 } }));
    remember();
    await settled(show());
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
