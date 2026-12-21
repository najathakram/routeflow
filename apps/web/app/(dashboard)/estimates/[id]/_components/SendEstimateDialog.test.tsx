import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { SendEstimateDialog } from "./SendEstimateDialog";

// W-2474: the dialog that emails an estimate as a PDF. To starts as the address on file; only a viewer who holds
// FINANCE may change it; the request carries email, to and the page's updatedAt, and goes out once.
const mutate = jest.fn();
let mockPending = false;
let mockDenied: string[] = [];
const toastMock = jest.fn();

jest.mock("@/lib/api/estimates", () => ({
  ...jest.requireActual("@/lib/api/estimates"),
  useEmailEstimate: () => ({ mutate, isPending: mockPending }),
}));
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => mockDenied,
}));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: toastMock, dismiss: jest.fn() }),
}));

const estimate = (email: string | null | undefined = "a@acme.test") => ({
  id: "est-1",
  estimateNumber: "EST-0001",
  updatedAt: "2026-12-01T10:00:00.000Z",
  customer: { id: "cust-1", businessName: "Acme Foods", email },
});

const show = (email?: string | null) =>
  renderWithProviders(
    <SendEstimateDialog estimate={estimate(email) as any} open onClose={jest.fn()} />,
  );

beforeEach(() => {
  jest.clearAllMocks();
  mockPending = false;
  mockDenied = [];
});

describe("SendEstimateDialog (W-2474)", () => {
  it("To is prefilled and read-only without FINANCE", () => {
    mockDenied = ["FINANCE"];
    show();
    const to = screen.getByLabelText("To");
    expect(to).toHaveValue("a@acme.test");
    expect(to).toHaveAttribute("readonly");
  });

  it("To is editable for a viewer who holds FINANCE", () => {
    show();
    expect(screen.getByLabelText("To")).not.toHaveAttribute("readonly");
  });

  it.each([null, "no-email+abc@placeholder.local"])(
    "with no real address on file (%p) Send is disabled and the add-address line shows",
    (email) => {
      mockDenied = ["FINANCE"];
      show(email);
      expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
      expect(
        screen.getByText(
          (_, el) =>
            el?.tagName === "P" &&
            el.textContent ===
              "No email on file for this customer. Add one on the customer's page.",
        ),
      ).toBeInTheDocument();
      expect(screen.getByRole("link", { name: /customer's page/i })).toHaveAttribute(
        "href",
        "/customers/cust-1",
      );
      expect(screen.getByLabelText("To")).not.toHaveValue("no-email+abc@placeholder.local");
    },
  );

  it("Send posts email, to and expectedUpdatedAt once, and success says Estimate emailed", async () => {
    const user = userEvent.setup();
    show();
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(mutate.mock.calls[0][0]).toEqual({
      id: "est-1",
      to: "a@acme.test",
      expectedUpdatedAt: "2026-12-01T10:00:00.000Z",
    });
    mutate.mock.calls[0][1].onSuccess({ sentTo: "a@acme.test" });
    expect(toastMock).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Estimate emailed", description: "Sent to a@acme.test." }),
    );
  });

  it("Send is disabled while a request is in flight", () => {
    mockPending = true;
    show();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
  });

  it("ESTIMATE_ALREADY_SENT shows Already emailed and makes no second request", async () => {
    const user = userEvent.setup();
    show();
    await user.click(screen.getByRole("button", { name: "Send" }));
    mutate.mock.calls[0][1].onError({
      response: {
        data: {
          code: "ESTIMATE_ALREADY_SENT",
          sentTo: "a@acme.test",
          sentAt: "2026-12-01T10:05:00.000Z",
        },
      },
    });
    await waitFor(() =>
      expect(toastMock).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Already emailed",
          description: expect.stringMatching(/^Sent to a@acme\.test on .*Nothing new was sent\.$/),
        }),
      ),
    );
    expect(mutate).toHaveBeenCalledTimes(1);
  });

  it("ESTIMATE_ALREADY_SENT with no delivered email reads Already marked as sent", async () => {
    const user = userEvent.setup();
    show();
    await user.click(screen.getByRole("button", { name: "Send" }));
    mutate.mock.calls[0][1].onError({ response: { data: { code: "ESTIMATE_ALREADY_SENT" } } });
    expect(toastMock).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Already marked as sent" }),
    );
  });
});
