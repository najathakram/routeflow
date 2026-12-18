import * as React from "react";
import { renderWithProviders, screen, fireEvent, waitFor } from "@/test-utils/render";
import { useLogContact } from "@/lib/api/follow-up";
import { FollowUpHistory } from "./follow-up-history";

/** W-1493 PR-5: the contact History opened from a Follow up row's Last contact line. */
const mockGet = jest.fn();
const mockPost = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    // Only the contact read is under test; the tenant settings read the zone hook makes gets an empty answer.
    get: (url: string, ...a: unknown[]) =>
      url === "/collections/contacts" ? mockGet(url, ...a) : Promise.resolve({ data: {} }),
    post: (...a: unknown[]) => mockPost(...a),
  },
}));

const entry = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  customerId: "c1",
  invoiceId: null,
  kind: "CONTACT",
  channel: "CALL",
  outcome: null,
  note: "",
  promiseAmount: null,
  promiseDate: null,
  userId: "u1",
  by: "pat",
  createdAt: "2026-12-17T10:00:00.000Z",
  ...extra,
});
const page = (rows: unknown[], hasMore = false) => ({ data: { rows, hasMore } });
const open = async () => {
  renderWithProviders(<FollowUpHistory customerId="c1" label="pat, 2 days ago (email)" />);
  fireEvent.click(screen.getByRole("button", { name: "Last contact: pat, 2 days ago (email)" }));
};

beforeEach(() => {
  mockGet.mockReset();
  mockPost.mockReset();
});

describe("FollowUpHistory", () => {
  it("lists entries newest first with plain labels; an unknown kind reads Update", async () => {
    mockGet.mockResolvedValue(
      page([
        entry("e1", { kind: "REMINDER_SENT", channel: "EMAIL" }),
        entry("e2", { kind: "STATEMENT_SENT", channel: "EMAIL" }),
        entry("e3", { outcome: "NO_ANSWER" }),
        entry("e4", { kind: "SOMETHING_NEW" }),
      ]),
    );
    await open();
    const items = await screen.findAllByRole("listitem");
    expect(items.map((li) => li.textContent?.split(" · ")[0])).toEqual([
      "Reminder emailed",
      "Statement emailed",
      "Call, no answer",
      "Update",
    ]);
    expect(screen.queryByText(/SOMETHING_NEW/)).toBeNull();
    expect(mockGet).toHaveBeenCalledWith("/collections/contacts", {
      params: { customerId: "c1", limit: 25, offset: 0 },
    });
  });

  it("is a toggle: aria-expanded follows it and nothing is read while closed", async () => {
    mockGet.mockResolvedValue(page([]));
    renderWithProviders(<FollowUpHistory customerId="c1" label="pat, today" />);
    const toggle = screen.getByRole("button", { name: "Last contact: pat, today" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(mockGet).not.toHaveBeenCalled();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    // The panel the toggle names exists once it is open.
    expect(document.getElementById(toggle.getAttribute("aria-controls") as string)).not.toBeNull();
  });

  it("a closed toggle names no panel (aria-controls would point at nothing) and is tall enough to tap on a phone", () => {
    mockGet.mockResolvedValue(page([]));
    renderWithProviders(<FollowUpHistory customerId="c1" label="pat, today" />);
    const toggle = screen.getByRole("button", { name: "Last contact: pat, today" });
    expect(toggle).not.toHaveAttribute("aria-controls");
    expect(toggle.className).toContain("max-md:min-h-11");
  });

  it("an empty history reads Nothing logged yet.", async () => {
    mockGet.mockResolvedValue(page([]));
    await open();
    expect(await screen.findByText("Nothing logged yet.")).toBeInTheDocument();
  });

  it.each(["America/Los_Angeles", "UTC"])(
    "a promise shows its date as the calendar day, the same in a %s browser zone",
    async (tz) => {
      const was = process.env.TZ;
      process.env.TZ = tz;
      try {
        mockGet.mockResolvedValue(
          page([
            entry("p1", {
              kind: "PROMISE",
              channel: null,
              promiseDate: "2026-12-20T00:00:00.000Z",
            }),
          ]),
        );
        await open();
        expect(await screen.findByText(/^Promised for Dec 20, 2026/)).toBeInTheDocument();
      } finally {
        if (was === undefined) delete process.env.TZ;
        else process.env.TZ = was;
      }
    },
  );

  it("shows 25 entries and Show more reads the next page", async () => {
    const first = Array.from({ length: 25 }, (_, i) => entry(`a${i}`));
    mockGet
      .mockResolvedValueOnce(page(first, true))
      .mockResolvedValueOnce(page([entry("b1", { kind: "DISPUTE_OPENED" })]));
    await open();
    expect(await screen.findAllByRole("listitem")).toHaveLength(25);
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    expect(await screen.findByText(/^Dispute opened/)).toBeInTheDocument();
    expect(mockGet).toHaveBeenLastCalledWith("/collections/contacts", {
      params: { customerId: "c1", limit: 25, offset: 25 },
    });
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  });

  it("a failed read says so and Try again reads once more", async () => {
    mockGet.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(page([entry("e1")]));
    await open();
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load the history.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText(/^Call/)).toBeInTheDocument();
  });

  it("logging a contact refreshes an open History", async () => {
    mockGet.mockResolvedValueOnce(page([])).mockResolvedValue(page([entry("e9")]));
    mockPost.mockResolvedValue({ data: { id: "e9" } });
    function Logger() {
      const log = useLogContact();
      return (
        <button onClick={() => log.mutate({ customerId: "c1", channel: "CALL" })}>Log it</button>
      );
    }
    renderWithProviders(
      <>
        <FollowUpHistory customerId="c1" label="pat, 2 days ago (email)" />
        <Logger />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: /^Last contact/ }));
    expect(await screen.findByText("Nothing logged yet.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Log it" }));
    await waitFor(() => expect(screen.queryByText("Nothing logged yet.")).toBeNull());
    expect(await screen.findByText(/^Call/)).toBeInTheDocument();
  });
});
