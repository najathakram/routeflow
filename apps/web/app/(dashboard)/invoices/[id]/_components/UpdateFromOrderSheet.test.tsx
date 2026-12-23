import * as React from "react";
import { QueryClient } from "@tanstack/react-query";
import { act, fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import type {
  UpdateFromOrderDryRunResult,
  UpdateFromOrderPreview,
  UpdateFromOrderRow,
} from "@routeflow/types";
import type { LineChoices } from "@/lib/api/update-from-order";

/**
 * B1659 PR-C2 (decision 2026-12-04 C2-1..C2-7, C2-12, C2-14, C2-15; beta re-cut A): the "Update from order" review
 * sheet. Nothing is preselected; "Keep all invoice figures" is one explicit click that answers DIFFERS rows only and
 * shows the new order total and the lowered lines first (O-22); every total is the server's; every refusal names its
 * next step with a working control (O-09); one apply, never a send.
 */
const mockApply = jest.fn();
const mockPreviewCalls: LineChoices[] = [];
const mockRefetch = jest.fn();
const mockSend = jest.fn();
let mockPending = false;
let mockRefusal: UpdateFromOrderPreview["refusal"] = null;
let mockRows: "mixed" | "match" | "feeOnly" | "groups" | "addOnly" | "priceOnly" = "mixed";
// L3: on a part-covered order Keep invoice writes no money back, so the server reports delta 0 and no lowering.
let mockPartCovered = false;
let mockPreviewError: unknown = null;
// lens-1207: the server's own in-step verdict (`outOfStep` on the preview); undefined = an answer without the field.
let mockOutOfStep: boolean | undefined;
// R-1576 LOW: the preview hook keeps the previous answer while a new one loads (placeholderData).
let mockPlaceholder = false;
const fig = (qty: number, unitPrice: number) => ({ qty, unitPrice, subtotal: qty * unitPrice });
const COLA = "order:oi-1";
const CHIPS = "order:oi-2";
const GRP = "order:oi-4";
const EXTRA = "invoice:ii-9";

function row(
  key: string,
  kind: UpdateFromOrderRow["kind"],
  description: string,
  invoice: UpdateFromOrderRow["invoice"],
  order: UpdateFromOrderRow["order"],
  allowed: UpdateFromOrderRow["allowed"],
  choices: LineChoices,
  lowersWhenKept = false,
): UpdateFromOrderRow {
  const choice = choices[key] ?? null;
  const partCovered = mockPartCovered && key === COLA;
  return {
    key,
    kind,
    description,
    invoice,
    order,
    billedElsewhere: 0,
    allowed,
    choice,
    // The server's money change to the order total: Keep invoice moves it by invoice minus order, Use order by nothing.
    orderDelta: choice
      ? choice === "USE_ORDER" || partCovered
        ? 0
        : (invoice?.subtotal ?? 0) - (order?.subtotal ?? 0)
      : null,
    lowersOrderLine: lowersWhenKept && choice === "KEEP_INVOICE" && !partCovered,
  };
}

function preview(choices: LineChoices): UpdateFromOrderPreview {
  const both = ["KEEP_INVOICE", "USE_ORDER"] as UpdateFromOrderRow["allowed"];
  const rows: UpdateFromOrderRow[] =
    mockRows === "priceOnly"
      ? [row(COLA, "DIFFERS", "Acme Cola 12", fig(10, 3), fig(10, 5), both, choices, true)]
      : mockRows === "match"
        ? [row("order:oi-7", "MATCH", "Acme Soda", fig(1, 2), fig(1, 2), [], choices)]
        : mockRows === "feeOnly"
          ? [
              row("order:oi-7", "MATCH", "Acme Soda", fig(1, 2), fig(1, 2), [], choices),
              row("invoice:ii-5", "KEPT_FEE", "Delivery fee", fig(1, 5), null, [], choices),
            ]
          : mockRows === "addOnly"
            ? [row("order:oi-3", "WILL_ADD", "Acme Water", null, fig(4, 2.5), [], choices)]
            : mockRows === "groups"
              ? [
                  {
                    ...row(
                      GRP,
                      "GROUP",
                      "Acme Juice",
                      fig(3, 5),
                      fig(2, 6),
                      ["USE_ORDER"],
                      choices,
                    ),
                    invoiceLines: [fig(1, 5), fig(2, 5)],
                  },
                  row(
                    EXTRA,
                    "UNPAIRED",
                    "Acme Ice",
                    fig(1, 3),
                    null,
                    ["KEEP_AS_EXTRA", "REMOVE"],
                    choices,
                  ),
                ]
              : [
                  // Chips first, so "lowered lines first" is a real reorder.
                  row(CHIPS, "DIFFERS", "Acme Chips", fig(3, 4), fig(1, 4), both, choices),
                  row(COLA, "DIFFERS", "Acme Cola 12", fig(2, 10), fig(5, 10), both, choices, true),
                  row("order:oi-3", "WILL_ADD", "Acme Water", null, fig(4, 2.5), [], choices),
                  row("invoice:ii-5", "KEPT_FEE", "Delivery fee", fig(1, 5), null, [], choices),
                ];
  const all = rows.every((r) => r.allowed.length === 0 || r.choice);
  const answer: UpdateFromOrderPreview = {
    invoiceId: "inv-1",
    invoiceNumber: "INV-0001",
    orderId: "o-1",
    orderNumber: "ORD-0001",
    refusal: mockRefusal,
    rows,
    previouslySent: true,
    invoiceTotalNow: 37,
    // C2-4: tax included, so never the naive sum of the rows.
    newInvoiceTotal: all ? 79.15 : null,
    orderTotalNow: 64,
    orderTotalAfter: all ? 42 : null,
    updatedAt: "2026-12-04T01:00:00.000Z",
    outOfStep: mockOutOfStep ?? true,
  };
  // An answer without the field (an older api during a deploy): the type says boolean, the wire may not.
  if (mockOutOfStep === undefined) delete (answer as Partial<UpdateFromOrderPreview>).outOfStep;
  return answer;
}

jest.mock("@/lib/api/update-from-order", () => ({
  ...jest.requireActual("@/lib/api/update-from-order"),
  useUpdateFromOrderPreview: (_id: string, choices: LineChoices) => {
    mockPreviewCalls.push(choices);
    return {
      data: mockPreviewError ? undefined : preview(choices),
      error: mockPreviewError,
      isLoading: false,
      isPlaceholderData: mockPlaceholder,
      refetch: mockRefetch,
    };
  },
  useApplyUpdateFromOrder: () => ({ mutateAsync: mockApply, isPending: mockPending }),
}));
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useSendInvoice: () => ({ mutateAsync: mockSend, mutate: mockSend, isPending: false }),
}));

import { UpdateFromOrderSheet } from "./UpdateFromOrderSheet";

const onUpdated = jest.fn();
const onClose = jest.fn();
const open = (props: Partial<React.ComponentProps<typeof UpdateFromOrderSheet>> = {}) =>
  renderWithProviders(
    <UpdateFromOrderSheet
      invoiceId="inv-1"
      open
      onClose={onClose}
      onUpdated={onUpdated}
      {...props}
    />,
  );
const line = (key: string) => screen.getByTestId(`ufo-line-${key}`);
const commit = () => screen.getByRole("button", { name: "Update invoice" });
const keepAll = () =>
  fireEvent.click(screen.getByRole("button", { name: "Keep all invoice figures" }));
const err409 = (code: string, extra: Record<string, unknown> = {}) => ({
  response: { status: 409, data: { code, message: "RAW", ...extra } },
});

beforeEach(() => {
  jest.clearAllMocks();
  mockPreviewCalls.length = 0;
  mockPending = false;
  mockRefusal = null;
  mockPartCovered = false;
  mockPreviewError = null;
  mockOutOfStep = undefined;
  mockPlaceholder = false;
  mockRows = "mixed";
  mockApply.mockResolvedValue({
    invoiceId: "inv-1",
    invoiceTotal: 79.15,
    orderTotal: 42,
    previouslySent: true,
  });
});

describe("Update from order review sheet (B1659 PR-C2)", () => {
  it("add-only (B1659's core case): items added to the order and nothing else differs still offers Update invoice", async () => {
    mockRows = "addOnly";
    open();
    expect(screen.getByTestId("ufo-will-add")).toHaveTextContent("Acme Water");
    // Nothing to choose: no per-line choices and no Keep all, but the one confirm is there and ready.
    expect(screen.queryByRole("button", { name: "Keep all invoice figures" })).toBeNull();
    expect(commit()).toBeEnabled();
    fireEvent.click(commit());
    await waitFor(() => expect(onUpdated).toHaveBeenCalledTimes(1));
    expect(mockApply).toHaveBeenCalledWith({
      choices: {},
      expectedUpdatedAt: "2026-12-04T01:00:00.000Z",
      expectedNewTotal: 79.15,
      expectedOrderTotal: 42,
    });
  });

  it("C2-1: preselects nothing; Update invoice waits for a choice on every line", () => {
    open();
    for (const key of [COLA, CHIPS]) {
      for (const r of within(line(key)).getAllByRole("radio")) expect(r).not.toBeChecked();
    }
    expect(commit()).toBeDisabled();
    expect(screen.getByTestId("ufo-invoice-total")).toHaveTextContent(
      "Choose for each line to see the new total",
    );
    fireEvent.click(within(line(COLA)).getByRole("radio", { name: "Use order" }));
    expect(commit()).toBeDisabled();
  });

  it("C2-2: Keep all invoice figures is one explicit click that answers every line and asks the server again", () => {
    open();
    keepAll();
    for (const key of [COLA, CHIPS]) {
      expect(within(line(key)).getByRole("radio", { name: "Keep invoice" })).toBeChecked();
    }
    expect(mockPreviewCalls.at(-1)).toEqual({ [COLA]: "KEEP_INVOICE", [CHIPS]: "KEEP_INVOICE" });
    expect(commit()).toBeEnabled();
  });

  it("C2-3 (O-22): after Keep all, the new order total and the lowered lines come first", () => {
    open();
    expect(screen.queryByTestId("ufo-order-lowered")).not.toBeInTheDocument();
    keepAll();
    expect(screen.getByTestId("ufo-order-after")).toHaveTextContent("Order total $64.00 to $42.00");
    const lowered = screen.getByTestId("ufo-order-lowered");
    expect(lowered).toHaveTextContent("Acme Cola 12: the order goes down $30.00");
    expect(lowered).not.toHaveTextContent("Acme Chips"); // raised, not lowered
    const keys = screen.getAllByTestId(/^ufo-line-/).map((el) => el.dataset.testid);
    expect(keys).toEqual([`ufo-line-${COLA}`, `ufo-line-${CHIPS}`]);
  });

  it("R-1576: Update invoice stays disabled while the shown answer is the previous one (placeholder), until the refetch lands", () => {
    mockPlaceholder = true;
    const { rerender } = open();
    keepAll();
    expect(commit()).toBeDisabled();
    mockPlaceholder = false;
    rerender(
      <UpdateFromOrderSheet invoiceId="inv-1" open onClose={onClose} onUpdated={onUpdated} />,
    );
    expect(commit()).toBeEnabled();
  });

  it("C2-4: shows the server's new invoice total, never a sum made in the browser", () => {
    open();
    keepAll();
    const total = screen.getByTestId("ufo-invoice-total");
    expect(total).toHaveTextContent("$37.00");
    expect(total).toHaveTextContent("$79.15");
  });

  it("C2-5: one apply with every choice and the three expected values", async () => {
    open();
    fireEvent.click(within(line(COLA)).getByRole("radio", { name: "Use order" }));
    fireEvent.click(within(line(CHIPS)).getByRole("radio", { name: "Keep invoice" }));
    fireEvent.click(commit());
    await waitFor(() => expect(onUpdated).toHaveBeenCalledTimes(1));
    expect(mockApply).toHaveBeenCalledTimes(1);
    expect(mockApply).toHaveBeenCalledWith({
      choices: { [COLA]: "USE_ORDER", [CHIPS]: "KEEP_INVOICE" },
      expectedUpdatedAt: "2026-12-04T01:00:00.000Z",
      expectedNewTotal: 79.15,
      expectedOrderTotal: 42,
    });
  });

  it("item 4: an apply error is pinned in the footer above the buttons, as an alert, wherever the list is scrolled", async () => {
    mockApply.mockRejectedValue(err409("UPDATE_FROM_ORDER_STALE"));
    open();
    keepAll();
    fireEvent.click(commit());
    const text = await screen.findByText("This invoice or order changed. Check the lines again.");
    const alert = text.closest('[role="alert"]') as HTMLElement;
    expect(alert).not.toBeNull();
    // Same container as the buttons, and ahead of them: it cannot sit off-screen above a long list.
    expect(alert.parentElement).toContainElement(commit());
    expect(alert.compareDocumentPosition(commit()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // ...and not also in the scrolling list.
    expect(
      screen.getAllByText("This invoice or order changed. Check the lines again."),
    ).toHaveLength(1);
  });

  it("C2-6b: a stale apply drops every cached answer, so an old choice set can never read as ready", async () => {
    const remove = jest.spyOn(QueryClient.prototype, "removeQueries");
    mockApply.mockRejectedValue(err409("UPDATE_FROM_ORDER_STALE"));
    open();
    keepAll();
    fireEvent.click(commit());
    await screen.findByText("This invoice or order changed. Check the lines again.");
    expect(remove).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: ["invoices", "inv-1", "update-from-order"] }),
    );
    remove.mockRestore();
  });

  it("the lowered list shows the money, so a price-only difference never reads as '10 to 10'", () => {
    mockRows = "priceOnly";
    open();
    keepAll();
    const lowered = screen.getByTestId("ufo-order-lowered");
    expect(lowered).toHaveTextContent("Acme Cola 12: the order goes down $20.00");
    expect(lowered).not.toHaveTextContent("10 to 10");
  });

  it("Keep all invoice figures only shows when a line differs; groups and extras have their own choices", () => {
    mockRows = "groups";
    open();
    expect(screen.queryByRole("button", { name: "Keep all invoice figures" })).toBeNull();
    expect(commit()).toBeDisabled();
  });

  it("an extra invoice line's keep choice says it is added to the order", () => {
    mockRows = "groups";
    open();
    expect(
      within(line(EXTRA)).getByRole("radio", { name: "Keep it and add it to the order" }),
    ).toBeInTheDocument();
    expect(within(line(EXTRA)).queryByRole("radio", { name: "Keep on invoice" })).toBeNull();
  });

  it("C2-6: a stale answer keeps the sheet and the choices and reads the lines again", async () => {
    mockApply.mockRejectedValue(err409("UPDATE_FROM_ORDER_STALE"));
    open();
    keepAll();
    fireEvent.click(commit());
    expect(
      await screen.findByText("This invoice or order changed. Check the lines again."),
    ).toBeInTheDocument();
    expect(mockRefetch).toHaveBeenCalled();
    expect(onUpdated).not.toHaveBeenCalled();
    expect(within(line(COLA)).getByRole("radio", { name: "Keep invoice" })).toBeChecked();
    expect(screen.queryByText("RAW")).not.toBeInTheDocument();
  });

  it("C2-7 (O-09): the payment refusal says what to do and its Open payments button goes there", () => {
    mockRefusal = { reason: "PAYMENT", nextStep: "OPEN_PAYMENTS", message: "RAW" };
    open();
    const box = screen.getByTestId("ufo-refusal");
    expect(box).toHaveTextContent(
      "A payment is recorded on this invoice, so it can't be updated from the order. Open the payment, void or move it, then update the invoice again.",
    );
    expect(within(box).getByRole("link", { name: "Open payments" })).toHaveAttribute(
      "href",
      "/invoices/inv-1#payment-history",
    );
    expect(screen.queryByRole("button", { name: "Update invoice" })).not.toBeInTheDocument();
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
  });

  it.each([
    ["NOT_DRAFT", "CREDIT_MEMO", "Open credit memos", "/credit-notes"],
    ["BATCH", "OPEN_INVOICE", "Open the invoice", "/invoices/inv-1"],
    ["WRITTEN_OFF", "OPEN_ORDER", "Open the order", "/orders/o-1"],
  ] as const)(
    "O-09: refusal %s with next step %s has a working link",
    (reason, nextStep, name, href) => {
      mockRefusal = { reason, nextStep, message: "RAW" };
      open();
      const box = screen.getByTestId("ufo-refusal");
      expect(box).not.toHaveTextContent("RAW");
      expect(within(box).getByRole("link", { name })).toHaveAttribute("href", href);
    },
  );

  it("O-09: refusal UNLINKED_ELSEWHERE says another invoice has a line to sort out first, and opens it", () => {
    mockRefusal = { reason: "UNLINKED_ELSEWHERE", nextStep: "OPEN_INVOICE", message: "RAW" };
    open();
    const box = screen.getByTestId("ufo-refusal");
    expect(box).toHaveTextContent(
      "Another invoice for this order has a line that matches none of the order's lines, so this one can't be updated yet. Open that invoice and fix that line first.",
    );
    expect(box).not.toHaveTextContent("RAW");
    expect(within(box).getByRole("link", { name: "Open the invoice" })).toBeInTheDocument();
  });

  it("units_v1: a preview refused UNIT_AWARE_LINE says why in plain words and opens the invoice, never a loading screen", () => {
    mockPreviewError = err409("UNIT_AWARE_LINE");
    open();
    const box = screen.getByTestId("ufo-refusal");
    expect(box).toHaveTextContent(
      "This invoice has lines sold in a unit that Update from order can't handle yet. Change those lines on the invoice.",
    );
    expect(box).not.toHaveTextContent("RAW");
    expect(within(box).getByRole("link", { name: "Open the invoice" })).toHaveAttribute(
      "href",
      "/invoices/inv-1",
    );
    expect(screen.queryByText("Loading the lines…")).not.toBeInTheDocument();
  });

  it("units_v1: an apply refused UNIT_AWARE_LINE shows the same words and writes nothing more", async () => {
    mockApply.mockRejectedValue(err409("UNIT_AWARE_LINE"));
    open();
    keepAll();
    fireEvent.click(commit());
    const box = await screen.findByTestId("ufo-refusal");
    expect(box).toHaveTextContent("lines sold in a unit that Update from order can't handle yet");
    expect(onUpdated).not.toHaveBeenCalled();
  });

  it("L3: when Keep invoice writes nothing back to the order line, the row says the order line keeps its figures and is not listed as lowered", () => {
    mockPartCovered = true;
    open();
    keepAll();
    expect(within(line(COLA)).getByText("The order line keeps its figures.")).toBeInTheDocument();
    expect(
      within(line(CHIPS)).queryByText("The order line keeps its figures."),
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId("ufo-order-lowered")).not.toBeInTheDocument();
  });

  it("O-09: an apply refused NOT_ALLOWED shows the same words and next step, and writes nothing more", async () => {
    mockApply.mockRejectedValue(
      err409("UPDATE_FROM_ORDER_NOT_ALLOWED", { reason: "PAYMENT", nextStep: "OPEN_PAYMENTS" }),
    );
    open();
    keepAll();
    fireEvent.click(commit());
    const box = await screen.findByTestId("ufo-refusal");
    expect(within(box).getByRole("link", { name: "Open payments" })).toBeInTheDocument();
    expect(onUpdated).not.toHaveBeenCalled();
  });

  const REASON =
    "The amounts already match the order. Update the invoice to finish bringing it in step.";
  const MATCHES = "This invoice already matches its order.";

  it.each([
    ["A1 (a): the server says out of step", true],
    ["A1 (c): the field is missing", undefined],
  ])(
    "%s, nothing to choose: the reason line and Update invoice, one apply with no choices",
    async (_n, v) => {
      mockRows = "match";
      mockOutOfStep = v;
      open();
      expect(screen.queryByText(MATCHES)).not.toBeInTheDocument();
      expect(screen.getByTestId("ufo-nothing-to-choose")).toHaveTextContent(REASON);
      expect(screen.queryByRole("button", { name: "Keep all invoice figures" })).toBeNull();
      expect(commit()).toBeEnabled();
      fireEvent.click(commit());
      await waitFor(() => expect(onUpdated).toHaveBeenCalledTimes(1));
      expect(mockApply).toHaveBeenCalledTimes(1);
      expect(mockApply).toHaveBeenCalledWith({
        choices: {},
        expectedUpdatedAt: "2026-12-04T01:00:00.000Z",
        expectedNewTotal: 79.15,
        expectedOrderTotal: 42,
      });
      expect(mockSend).not.toHaveBeenCalled();
    },
  );

  it("A1 (b): the server says in step and nothing differs: it says so, offers Close only", () => {
    mockRows = "match";
    mockOutOfStep = false;
    open();
    expect(screen.getByText(MATCHES)).toBeInTheDocument();
    expect(screen.queryByTestId("ufo-nothing-to-choose")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Update invoice" })).not.toBeInTheDocument();
    // The header X and the footer button are both "Close"; the footer one is the only text button left.
    expect(screen.getAllByRole("button", { name: "Close" })).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
  });

  it("A1: the nothing-to-choose line is not shown when there are lines to choose or add", () => {
    open();
    expect(screen.queryByTestId("ufo-nothing-to-choose")).not.toBeInTheDocument();
  });

  it("C2-14: a group row has one option and its amount change; Remove needs its own tick", () => {
    mockRows = "groups";
    open();
    const grp = line(GRP);
    expect(within(grp).getAllByRole("radio")).toHaveLength(1);
    expect(grp).toHaveTextContent("$15.00 to $12.00");
    // Keep all answers DIFFERS rows only, so with none it is not offered and nothing is ticked for the clerk.
    expect(
      screen.queryByRole("button", { name: "Keep all invoice figures" }),
    ).not.toBeInTheDocument();
    for (const r of within(line(EXTRA)).getAllByRole("radio")) expect(r).not.toBeChecked();
    expect(within(grp).getByRole("radio")).not.toBeChecked();
    expect(commit()).toBeDisabled();
    fireEvent.click(within(grp).getByRole("radio", { name: "Use order" }));
    fireEvent.click(within(line(EXTRA)).getByRole("radio", { name: "Remove from invoice" }));
    expect(commit()).toBeEnabled();
  });

  it("C2-15: never sends; a draft sent before says the customer has an earlier copy", async () => {
    open();
    expect(
      screen.getByText("Your customer has an earlier copy. Send this one when you're ready."),
    ).toBeInTheDocument();
    keepAll();
    fireEvent.click(commit());
    await waitFor(() => expect(onUpdated).toHaveBeenCalled());
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("lists what will be added and the fee lines it leaves alone", () => {
    open();
    expect(screen.getByTestId("ufo-will-add")).toHaveTextContent("Acme Water");
    expect(screen.getByTestId("ufo-untouched")).toHaveTextContent("Delivery fee");
  });

  it("O-10: the commit is disabled while the update runs, so a double click writes once", () => {
    mockPending = true;
    open();
    keepAll();
    expect(commit()).toBeDisabled();
  });

  it("C2-10: from an order's refusal the commit hands the block to the order save instead of applying", () => {
    const onCommit = jest.fn();
    open({ commitLabel: "Update invoice and save", onCommit });
    keepAll();
    fireEvent.click(screen.getByRole("button", { name: "Update invoice and save" }));
    expect(mockApply).not.toHaveBeenCalled();
    expect(onCommit).toHaveBeenCalledWith({
      choices: { [COLA]: "KEEP_INVOICE", [CHIPS]: "KEEP_INVOICE" },
      expectedUpdatedAt: "2026-12-04T01:00:00.000Z",
      expectedNewTotal: 79.15,
      expectedOrderTotal: 42,
    });
  });

  it("C2-11: a refused combined save keeps the sheet and the choices and shows the code's words", () => {
    const { rerender } = open({ onCommit: jest.fn() });
    keepAll();
    rerender(
      <UpdateFromOrderSheet
        invoiceId="inv-1"
        open
        onClose={onClose}
        onCommit={jest.fn()}
        error={err409("UPDATE_FROM_ORDER_CHOICE_MISSING", { keys: [COLA] })}
      />,
    );
    expect(
      screen.getByText("Choose for every line first, then update the invoice."),
    ).toBeInTheDocument();
    expect(within(line(COLA)).getByRole("radio", { name: "Keep invoice" })).toBeChecked();
  });
});

/**
 * B1659 C2b, SA amendments 3 and 4: opened from a refused order edit the sheet starts from the 409's `invoicePreview` (the
 * post-edit order total first), prices the clerk's choices with ONE debounced dry run of the edit, and confirms only on a
 * preview built for exactly the current choices, sending the dry run's values.
 */
describe("Update from order sheet in an order edit (B1659 C2b, amendments 3 and 4)", () => {
  const initial = (): UpdateFromOrderPreview => ({ ...preview({}), orderTotalNow: 99 });
  const dryResult = (choices: LineChoices): UpdateFromOrderDryRunResult => ({
    dryRun: true,
    invoicePreview: {
      ...preview(choices),
      orderTotalNow: 99,
      newInvoiceTotal: 80.5,
      orderTotalAfter: 43,
      updatedAt: "2026-12-04T01:05:00.000Z",
    },
    wouldRefuse: null,
  });
  let resolvers: Array<() => void> = [];
  const dryRun = jest.fn(
    (choices: LineChoices) =>
      new Promise<UpdateFromOrderDryRunResult>((res) => {
        resolvers.push(() => res(dryResult(choices)));
      }),
  );
  const openEdit = (props: Partial<React.ComponentProps<typeof UpdateFromOrderSheet>> = {}) =>
    open({ edit: { initialPreview: initial(), dryRun }, onCommit: jest.fn(), ...props });
  const settle = async () => {
    await act(async () => {
      resolvers.splice(0).forEach((r) => r());
    });
  };

  beforeEach(() => {
    jest.useFakeTimers();
    resolvers = [];
    dryRun.mockClear();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it("add-only edit (the core case): a refused add-line save still offers the confirm, and it hands the block over", () => {
    mockRows = "addOnly";
    const onCommit = jest.fn();
    openEdit({ onCommit, commitLabel: "Update invoice and save" });
    expect(screen.queryByRole("button", { name: "Keep all invoice figures" })).toBeNull();
    const save = screen.getByRole("button", { name: "Update invoice and save" });
    expect(save).toBeEnabled();
    fireEvent.click(save);
    expect(dryRun).not.toHaveBeenCalled(); // the 409's own preview already prices the empty choice set
    expect(onCommit).toHaveBeenCalledWith({
      choices: {},
      expectedUpdatedAt: "2026-12-04T01:00:00.000Z",
      expectedNewTotal: 79.15,
      expectedOrderTotal: 42,
    });
  });

  it("opens from the 409's preview, post-edit order total first, and asks for no other preview", () => {
    openEdit();
    expect(screen.getByTestId("ufo-order-total")).toHaveTextContent(
      "Order total with your edit $99.00",
    );
    expect(dryRun).not.toHaveBeenCalled();
    // The preview hook's own answer (order total 64) is not what the sheet shows.
    expect(screen.queryByText(/\$64\.00/)).not.toBeInTheDocument();
    expect(commit()).toBeDisabled();
  });

  it("Keep all fires one dry run and shows orderTotalAfter and the lowered lines first", async () => {
    openEdit();
    keepAll();
    expect(dryRun).not.toHaveBeenCalled(); // debounced
    act(() => {
      jest.advanceTimersByTime(400);
    });
    expect(dryRun).toHaveBeenCalledTimes(1);
    expect(dryRun).toHaveBeenCalledWith({ [COLA]: "KEEP_INVOICE", [CHIPS]: "KEEP_INVOICE" });
    await settle();
    expect(screen.getByTestId("ufo-order-after")).toHaveTextContent("Order total $99.00 to $43.00");
    expect(screen.getByTestId("ufo-order-lowered")).toHaveTextContent("Acme Cola 12");
    const keys = screen.getAllByTestId(/^ufo-line-/).map((el) => el.dataset.testid);
    expect(keys).toEqual([`ufo-line-${COLA}`, `ufo-line-${CHIPS}`]);
  });

  it("Confirm is disabled until the preview matches the current choices", async () => {
    openEdit();
    keepAll();
    expect(commit()).toBeDisabled(); // answered, but no preview for these choices yet
    act(() => {
      jest.advanceTimersByTime(400);
    });
    expect(commit()).toBeDisabled(); // the dry run is in flight
    await settle();
    expect(commit()).toBeEnabled();
    fireEvent.click(within(line(COLA)).getByRole("radio", { name: "Use order" }));
    expect(commit()).toBeDisabled(); // the shown preview is for the old choices
    act(() => {
      jest.advanceTimersByTime(400);
    });
    await settle();
    expect(dryRun).toHaveBeenCalledTimes(2);
    expect(commit()).toBeEnabled();
  });

  it("Confirm sends the dry run's four values", async () => {
    const onCommit = jest.fn();
    openEdit({ onCommit });
    keepAll();
    act(() => {
      jest.advanceTimersByTime(400);
    });
    await settle();
    fireEvent.click(commit());
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith({
      choices: { [COLA]: "KEEP_INVOICE", [CHIPS]: "KEEP_INVOICE" },
      expectedUpdatedAt: "2026-12-04T01:05:00.000Z",
      expectedNewTotal: 80.5,
      expectedOrderTotal: 43,
    });
  });

  it("a dry run that would be refused keeps Confirm off and says why in fixed words", async () => {
    dryRun.mockImplementationOnce(
      (choices) =>
        new Promise((res) => {
          resolvers.push(() =>
            res({ ...dryResult(choices), wouldRefuse: "UPDATE_FROM_ORDER_NOT_ALLOWED" as never }),
          );
        }),
    );
    openEdit();
    keepAll();
    act(() => {
      jest.advanceTimersByTime(400);
    });
    await settle();
    expect(commit()).toBeDisabled();
    expect(screen.queryByText("RAW")).not.toBeInTheDocument();
  });

  it("a stale confirm brings a fresh preview in place and keeps the choices", async () => {
    const { rerender } = openEdit();
    keepAll();
    act(() => {
      jest.advanceTimersByTime(400);
    });
    await settle();
    const fresh = {
      ...dryResult({ [COLA]: "KEEP_INVOICE", [CHIPS]: "KEEP_INVOICE" }).invoicePreview,
    };
    rerender(
      <UpdateFromOrderSheet
        invoiceId="inv-1"
        open
        onClose={onClose}
        onCommit={jest.fn()}
        edit={{ initialPreview: initial(), dryRun }}
        error={err409("UPDATE_FROM_ORDER_STALE", {
          invoicePreview: { ...fresh, newInvoiceTotal: 81, updatedAt: "2026-12-04T01:09:00.000Z" },
        })}
      />,
    );
    expect(within(line(COLA)).getByRole("radio", { name: "Keep invoice" })).toBeChecked();
    expect(screen.getByTestId("ufo-invoice-total")).toHaveTextContent("$81.00");
    expect(commit()).toBeEnabled();
  });

  it("a failed dry run offers Try again and a retry prices the same choices", async () => {
    dryRun.mockImplementationOnce(() => Promise.reject(err409("SOMETHING")));
    openEdit();
    keepAll();
    act(() => {
      jest.advanceTimersByTime(400);
    });
    await settle();
    expect(commit()).toBeDisabled();
    act(() => {
      jest.advanceTimersByTime(2000);
    });
    expect(dryRun).toHaveBeenCalledTimes(1); // no retry loop on its own
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    act(() => {
      jest.advanceTimersByTime(400);
    });
    await settle();
    expect(dryRun).toHaveBeenCalledTimes(2);
    expect(commit()).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
  });

  it("the new order total shows even when no line is lowered (a raised line)", async () => {
    dryRun.mockImplementationOnce(
      (choices) =>
        new Promise((res) => {
          resolvers.push(() => {
            const r = dryResult(choices);
            res({
              ...r,
              invoicePreview: {
                ...r.invoicePreview,
                rows: r.invoicePreview.rows.map((x) => ({ ...x, lowersOrderLine: false })),
              },
            });
          });
        }),
    );
    openEdit();
    keepAll();
    act(() => {
      jest.advanceTimersByTime(400);
    });
    await settle();
    expect(screen.getByTestId("ufo-order-after")).toHaveTextContent("Order total $99.00 to $43.00");
    expect(screen.queryByTestId("ufo-order-lowered")).not.toBeInTheDocument();
  });

  it("W-2783: names each other invoice the save changes with its old and new total, for the current choices only", async () => {
    dryRun.mockImplementationOnce(
      (choices) =>
        new Promise((res) => {
          resolvers.push(() => {
            const r = dryResult(choices);
            r.invoicePreview.otherInvoices = [
              { invoiceId: "inv-7", invoiceNumber: "INV-7", totalNow: 100, newTotal: 30 },
              { invoiceId: "inv-8", invoiceNumber: "INV-8", totalNow: 50, newTotal: 0 },
            ];
            res(r);
          });
        }),
    );
    openEdit();
    expect(screen.queryByTestId("ufo-other-invoices")).not.toBeInTheDocument();
    keepAll();
    act(() => {
      jest.advanceTimersByTime(400);
    });
    await settle();
    const others = within(screen.getByTestId("ufo-other-invoices"));
    expect(others.getAllByRole("term").map((t) => t.textContent)).toEqual([
      "Invoice INV-7",
      "Invoice INV-8",
    ]);
    expect(others.getAllByRole("definition").map((d) => d.textContent)).toEqual([
      "$100.00 → $30.00",
      "$50.00 → $0.00",
    ]);
    fireEvent.click(within(line(COLA)).getByRole("radio", { name: "Use order" }));
    expect(screen.queryByTestId("ufo-other-invoices")).not.toBeInTheDocument(); // those figures were for the old choices
  });

  it("W-2783: an invoice that can't follow the order is named with its total, and the update can still be saved", async () => {
    dryRun.mockImplementationOnce(
      (choices) =>
        new Promise((res) => {
          resolvers.push(() => {
            const r = dryResult(choices);
            r.invoicePreview.otherInvoices = [
              {
                invoiceId: "inv-7",
                invoiceNumber: "INV-7",
                totalNow: 100,
                newTotal: 100,
                staysAsIs: true,
              },
              { invoiceId: "inv-8", invoiceNumber: "INV-8", totalNow: 50, newTotal: 20 },
            ];
            res(r);
          });
        }),
    );
    const onCommit = jest.fn();
    openEdit({ onCommit });
    keepAll();
    act(() => {
      jest.advanceTimersByTime(400);
    });
    await settle();
    const others = within(screen.getByTestId("ufo-other-invoices"));
    expect(others.getByText("Other invoices on this order")).toBeInTheDocument();
    expect(others.getAllByRole("definition").map((d) => d.textContent)).toEqual([
      "$100.00, stays as it is",
      "$50.00 → $20.00",
    ]);
    expect(commit()).toBeEnabled();
    fireEvent.click(commit());
    // the save confirms what the sheet said about them too
    expect(
      onCommit.mock.calls[0][0].expectedOtherInvoices.map((o: { newTotal: number }) => o.newTotal),
    ).toEqual([100, 20]);
  });

  it("a stale confirm whose fresh preview has no totals is priced again by a dry run", async () => {
    const { rerender } = openEdit();
    keepAll();
    act(() => {
      jest.advanceTimersByTime(400);
    });
    await settle();
    expect(dryRun).toHaveBeenCalledTimes(1);
    const bare = { ...dryResult({}).invoicePreview, newInvoiceTotal: null, orderTotalAfter: null };
    rerender(
      <UpdateFromOrderSheet
        invoiceId="inv-1"
        open
        onClose={onClose}
        onCommit={jest.fn()}
        edit={{ initialPreview: initial(), dryRun }}
        error={err409("UPDATE_FROM_ORDER_STALE", { invoicePreview: bare })}
      />,
    );
    expect(commit()).toBeDisabled();
    act(() => {
      jest.advanceTimersByTime(400);
    });
    await settle();
    expect(dryRun).toHaveBeenCalledTimes(2);
    expect(commit()).toBeEnabled();
  });

  it("a dry run that would be refused says so in the sheet's fixed words", async () => {
    dryRun.mockImplementationOnce(
      (choices) =>
        new Promise((res) => {
          resolvers.push(() =>
            res({ ...dryResult(choices), wouldRefuse: "ORDER_INVOICES_NEED_REVIEW" as never }),
          );
        }),
    );
    openEdit();
    keepAll();
    act(() => {
      jest.advanceTimersByTime(400);
    });
    await settle();
    expect(
      screen.getByText(
        "These choices still leave the invoice out of step with the order. Change a choice, or close and edit the order.",
      ),
    ).toBeInTheDocument();
    expect(commit()).toBeDisabled();
  });

  // R-1544 note 10: the dry run's wouldRefuse is the code the real save would get; each gets plain words and keeps Confirm off.
  it.each([
    [
      "UPDATE_FROM_ORDER_CHOICE_MISSING",
      "Choose Keep or Use order for every line to see the new total.",
    ],
    ["UPDATE_FROM_ORDER_NOT_ALLOWED", "This invoice can't be updated from the order right now."],
  ])("a dry run that would be refused with %s says it in plain words", async (code, words) => {
    dryRun.mockImplementationOnce(
      (choices) =>
        new Promise((res) => {
          resolvers.push(() => res({ ...dryResult(choices), wouldRefuse: code as never }));
        }),
    );
    openEdit();
    keepAll();
    act(() => {
      jest.advanceTimersByTime(400);
    });
    await settle();
    expect(screen.getByText(words)).toBeInTheDocument();
    expect(commit()).toBeDisabled();
  });

  // lens-1207 (C2b): nothing to choose and the server does not say in step. One dry run with no choices prices it, then the
  // one confirm saves with that dry run's four values. The reason line stands in for the dead-end "already matches".
  it.each([
    ["the server says out of step", true],
    ["the field is missing", undefined],
  ])(
    "lens-1207: nothing to choose and %s: one dry run with {}, then Update invoice and save",
    async (_n, v) => {
      mockRows = "match";
      mockOutOfStep = v;
      const onCommit = jest.fn();
      openEdit({ onCommit, commitLabel: "Update invoice and save" });
      expect(screen.queryByText("This invoice already matches its order.")).not.toBeInTheDocument();
      expect(screen.getByTestId("ufo-nothing-to-choose")).toHaveTextContent(
        "The amounts already match the order. Update the invoice to finish bringing it in step.",
      );
      const save = screen.getByRole("button", { name: "Update invoice and save" });
      expect(save).toBeDisabled(); // not before the dry run settles
      expect(dryRun).not.toHaveBeenCalled(); // debounced
      act(() => {
        jest.advanceTimersByTime(400);
      });
      expect(dryRun).toHaveBeenCalledTimes(1);
      expect(dryRun).toHaveBeenCalledWith({});
      await settle();
      expect(dryRun).toHaveBeenCalledTimes(1);
      expect(save).toBeEnabled();
      fireEvent.click(save);
      expect(onCommit).toHaveBeenCalledTimes(1);
      expect(onCommit).toHaveBeenCalledWith({
        choices: {},
        expectedUpdatedAt: "2026-12-04T01:05:00.000Z",
        expectedNewTotal: 80.5,
        expectedOrderTotal: 43,
      });
    },
  );

  it("lens-1207: nothing to choose and the server says in step: it says so, no dry run, Close only", () => {
    mockRows = "match";
    mockOutOfStep = false;
    openEdit({ commitLabel: "Update invoice and save" });
    act(() => {
      jest.advanceTimersByTime(400);
    });
    expect(screen.getByText("This invoice already matches its order.")).toBeInTheDocument();
    expect(dryRun).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Update invoice and save" })).toBeNull();
  });

  // R-1544 note 11 (quick-1430): a refusal whose plan is only MATCH and a hand-added fee, with the server saying in step, must not
  // say "already matches" (it contradicts the refusal). It names the one real next step, and offers nothing to press but Close.
  it("note 11: only MATCH and KEPT_FEE rows with outOfStep false: the fee sentence, Close only, no dry run", () => {
    mockRows = "feeOnly";
    mockOutOfStep = false;
    openEdit({ commitLabel: "Update invoice and save" });
    act(() => {
      jest.advanceTimersByTime(400);
    });
    expect(screen.getByTestId("ufo-fee-only")).toHaveTextContent(
      "This invoice has a charge added by hand that order changes can't update. Change the invoice itself.",
    );
    expect(screen.queryByText("This invoice already matches its order.")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Update invoice and save" })).toBeNull();
    // the footer says Close, not Cancel (the dialog's own X is the other Close)
    expect(screen.getAllByRole("button", { name: "Close" })).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(dryRun).not.toHaveBeenCalled();
  });

  it("shows the working state while a dry run is in flight, and Saving… while the save runs", async () => {
    const { rerender } = openEdit();
    keepAll();
    act(() => {
      jest.advanceTimersByTime(400);
    });
    expect(screen.getByTestId("ufo-invoice-total")).toHaveTextContent("Working out the new total");
    await settle();
    rerender(
      <UpdateFromOrderSheet
        invoiceId="inv-1"
        open
        onClose={onClose}
        onCommit={jest.fn()}
        edit={{ initialPreview: initial(), dryRun }}
        busy
      />,
    );
    expect(screen.getByRole("button", { name: "Saving…" })).toBeDisabled();
  });

  it("Keep all invoice figures is offered only when a line differs", () => {
    mockRows = "groups";
    openEdit({ edit: undefined, onCommit: undefined });
    expect(
      screen.queryByRole("button", { name: "Keep all invoice figures" }),
    ).not.toBeInTheDocument();
  });
});
