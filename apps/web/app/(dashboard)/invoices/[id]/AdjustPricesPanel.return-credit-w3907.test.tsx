/** W-3907: goods came back, so their credit memo follows the price; the panel says so before and after saving. */
import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AdjustPricesPanel } from "./AdjustPricesPanel";

const toast = jest.fn();
const post = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast, dismiss: jest.fn() }),
}));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { post: (...a: unknown[]) => post(...a) },
}));

const BEFORE = "Goods came back on this invoice. The credit memo changes with the price.";

function open(returnMemos?: { follow: string[]; stay: string[] }) {
  const invoice: any = {
    id: "inv-1",
    customer: { businessName: "Acme Foods" },
    items: [{ id: "l1", description: "Tea", qty: 10, unitPrice: 50 }],
    returnMemos,
  };
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AdjustPricesPanel invoice={invoice} onClose={jest.fn()} />
    </QueryClientProvider>,
  );
}

/** Saves 45.00 and gives the message's text. */
async function said(answer: object, stay: string[] = []): Promise<string> {
  post.mockResolvedValueOnce({ data: { id: "inv-1", ...answer } });
  open({ follow: ["CN-12"], stay });
  fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "45" } });
  fireEvent.click(screen.getByRole("button", { name: "Apply price changes" }));
  await waitFor(() => expect(toast).toHaveBeenCalled());
  return toast.mock.calls[0][0].description;
}

beforeEach(() => jest.clearAllMocks());

it.each<[string, { follow: string[]; stay: string[] } | undefined, string[]]>([
  ["a memo that will be replaced", { follow: ["CN-12"], stay: [] }, [BEFORE]],
  ["a memo that stays", { follow: [], stay: ["CN-13"] }, ["CN-13 keeps its amount."]],
  ["two that stay", { follow: [], stay: ["CN-13", "CN-14"] }, ["CN-13, CN-14 keep their amounts."]],
  ["one of each", { follow: ["CN-12"], stay: ["CN-13"] }, [BEFORE, "CN-13 keeps its amount."]],
  ["no return", undefined, []],
])("before saving, %s", (_name, memos, texts) => {
  open(memos);
  const shown = screen.queryByTestId("adjust-memos")?.textContent ?? "";
  expect(shown).toBe(texts.join(" "));
});

const SAVED = "Invoice prices have been adjusted.";

it.each([
  ["no memo", {}, SAVED],
  [
    "a replaced memo",
    { memos: [{ old: "CN-12", new: "CN-15", from: 100, to: 90 }], kept: [] },
    `${SAVED} CN-12 was replaced by CN-15: $90.00 instead of $100.00. If the customer has CN-12, send CN-15.`,
  ],
  [
    "goods worth nothing now",
    { memos: [{ old: "CN-12", new: null, from: 100, to: 0 }], kept: [] },
    `${SAVED} CN-12 was voided: at the new price the returned goods are worth $0.00.`,
  ],
  ...(
    [
      ["TYPED", " because its amount was set by hand"],
      ["APPROVED_LOWER", " because a lower amount was approved"],
      ["USED", " because it was used on another invoice or paid out"],
      ["OTHER", ""],
    ] as const
  ).map(([reason, why]): [string, object, string] => [
    `a memo that stays: ${reason}`,
    { memos: [], kept: [{ number: "CN-12", amount: 100, atNewPrice: 90, reason }] },
    `${SAVED} CN-12 stays at $100.00${why}. At the new price the returned goods are worth $90.00.`,
  ]),
])("after saving, %s", async (_name, answer, text) => {
  expect(await said(answer)).toBe(text);
});

it("after saving, a memo made by hand for the whole invoice is named, one already named is not", async () => {
  const kept = [{ number: "CN-12", amount: 100, atNewPrice: 90, reason: "TYPED" }];
  expect(await said({ kept }, ["CN-12", "CN-13"])).toBe(
    `${SAVED} CN-12 stays at $100.00 because its amount was set by hand. At the new price the returned goods are worth $90.00. CN-13 keeps its amount.`,
  );
});

it("after saving, an invoice that was not changed names no memo", async () => {
  expect(await said({ bulkSourceNotChanged: true }, ["CN-13"])).not.toContain("CN-13");
});
