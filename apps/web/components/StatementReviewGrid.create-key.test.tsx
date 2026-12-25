import * as React from "react";
import { screen, fireEvent, waitFor, renderWithProviders } from "@/test-utils/render";
import { StatementReviewGrid } from "./StatementReviewGrid";

/** W-3004: statement review makes many bills, so each line has its own Idempotency-Key. */

const mockPost = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn(async () => ({ data: { data: [] } })),
    post: (...a: unknown[]) => mockPost(...a),
  },
}));

const line = (refNumber: string) => ({
  kind: "INVOICE" as const,
  refNumber,
  date: "2026-12-01",
  amount: 10,
});
const lines = [line("A-1"), line("A-2")];
const result = {
  scanId: "scan1",
  supplier: "Acme Supply",
  supplierId: "s1",
  periodStart: null,
  periodEnd: null,
  openingBalance: null,
  closingBalance: null,
  lines,
  matches: lines.map((l) => ({
    line: l,
    tier: "UNMATCHED",
    billId: null,
    preChecked: false,
    candidates: [],
  })),
} as any;

const keys = () => mockPost.mock.calls.map((c) => c[2]?.headers?.["Idempotency-Key"]);
const buttons = () => screen.getAllByRole("button", { name: /Create bill from line/ });
async function press(i: number, times: number) {
  await waitFor(() => expect(buttons()[i]).toBeEnabled());
  fireEvent.click(buttons()[i]);
  await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(times));
  await new Promise((r) => setTimeout(r, 0));
}

beforeEach(() => jest.clearAllMocks());

it("one key per line, kept for that line after a lost answer", async () => {
  mockPost.mockRejectedValue(new Error("timeout"));
  renderWithProviders(<StatementReviewGrid result={result} onApplied={jest.fn()} />);
  await press(0, 1);
  await press(1, 2);
  await press(0, 3);
  expect(keys()[0]).toBeTruthy();
  expect(keys()[1]).not.toBe(keys()[0]);
  expect(keys()[2]).toBe(keys()[0]);
});

it("a line already saved by the first try is linked and offers no second create", async () => {
  mockPost.mockRejectedValueOnce(new Error("timeout")).mockRejectedValue(
    Object.assign(new Error("x"), {
      response: { status: 409, data: { code: "VENDOR_BILL_KEY_CONFLICT", savedBillId: "b7" } },
    }),
  );
  renderWithProviders(<StatementReviewGrid result={result} onApplied={jest.fn()} />);
  await press(0, 1);
  await press(0, 2);
  expect(await screen.findByRole("link", { name: /first try/i })).toHaveAttribute(
    "href",
    "/vendor-bills/b7",
  );
  expect(buttons()).toHaveLength(1);
});

it("after 'deleted since', one press sends the same line under a new key", async () => {
  mockPost.mockRejectedValue(
    Object.assign(new Error("x"), {
      response: { status: 410, data: { code: "VENDOR_BILL_REPLAY_TARGET_REMOVED" } },
    }),
  );
  renderWithProviders(<StatementReviewGrid result={result} onApplied={jest.fn()} />);
  await press(0, 1);
  expect(await screen.findByText(/Press the button again/)).toBeInTheDocument();
  await press(0, 2);
  expect(keys()[1]).not.toBe(keys()[0]);
  expect(mockPost.mock.calls[1][1]).toEqual(mockPost.mock.calls[0][1]);
});
