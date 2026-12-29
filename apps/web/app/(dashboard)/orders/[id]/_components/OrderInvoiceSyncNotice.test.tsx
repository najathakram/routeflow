import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";

/**
 * B1659 PR-C2, beta re-cut A (i), C2-9..C2-11: a refused order edit (409 ORDER_INVOICES_NEED_REVIEW) opens "Update from
 * order" IN PLACE over the edit form; the typed edits stay in the editor; the sheet's commit re-runs the SAME order save
 * with the `invoiceUpdate` block (one request: Save, Keep all invoice figures, Update invoice). A refused combined save
 * keeps the sheet. Where no single draft can be updated, the notice names its next step: Open invoice. Drivers and
 * buyers never see the sheet.
 */
let mockRole = "OPERATOR";
const mockPatch = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: { patch: (...a: unknown[]) => mockPatch(...a) },
}));
jest.mock("@/lib/auth-context", () => ({
  useOptionalAuth: () => ({ user: { role: mockRole } }),
}));
jest.mock("../../../invoices/[id]/_components/UpdateFromOrderSheet", () => ({
  UpdateFromOrderSheet: (p: {
    open: boolean;
    invoiceId: string;
    commitLabel?: string;
    busy?: boolean;
    edit?: {
      initialPreview: { invoiceId: string };
      dryRun: (c: Record<string, string>) => Promise<unknown>;
    };
    onCommit?: (b: unknown) => void;
    onClose: () => void;
    error?: { response?: { data?: { code?: string } } } | null;
  }) =>
    p.open ? (
      <div data-testid="ufo-sheet">
        {p.invoiceId}
        <span data-testid="ufo-error">{p.error?.response?.data?.code ?? ""}</span>
        <span data-testid="ufo-busy">{String(!!p.busy)}</span>
        <span data-testid="ufo-edit-preview">{p.edit?.initialPreview.invoiceId ?? ""}</span>
        <button onClick={() => void p.edit?.dryRun({ "order:oi-1": "KEEP_INVOICE" })}>
          dry run
        </button>
        <button onClick={() => p.onCommit?.(BLOCK)}>{p.commitLabel}</button>
        <button onClick={p.onClose}>close sheet</button>
      </div>
    ) : null,
}));

import { useOrderInvoiceSyncGuard } from "./OrderInvoiceSyncNotice";

const BLOCK = {
  choices: { "order:oi-1": "KEEP_INVOICE" },
  expectedUpdatedAt: "2026-12-04T01:00:00.000Z",
  expectedNewTotal: 72,
  expectedOrderTotal: 72,
};
const PREVIEW = { invoiceId: "inv-1", orderTotalNow: 99 };
// The refused request's own body rides on the axios error, so the dry run can re-send it with the block.
const REFUSED_BODY = {
  items: ["typed"],
  expectedRevisionNumber: 3,
  ackSentRevert: true,
  restrictionOverrides: [{ lineKey: "oi-1", reason: "Dummy reason for a test" }],
  warningHash: "hash-1",
};
const needReview = {
  config: { data: JSON.stringify(REFUSED_BODY) },
  response: {
    status: 409,
    data: {
      code: "ORDER_INVOICES_NEED_REVIEW",
      message: "RAW SERVER TEXT",
      invoicePreview: PREVIEW,
    },
  },
};
const needReviewNoPreview = {
  response: {
    status: 409,
    data: { code: "ORDER_INVOICES_NEED_REVIEW", message: "RAW SERVER TEXT" },
  },
};
const overpay = { response: { status: 409, data: { code: "ORDER_EDIT_WOULD_OVERPAY" } } };
const unitAware = { response: { status: 409, data: { code: "UNIT_AWARE_LINE" } } };
const stale = { response: { status: 409, data: { code: "UPDATE_FROM_ORDER_STALE" } } };
type Inv = {
  id: string;
  status: string;
  invoiceNumber?: string;
  payments?: Array<{ id: string }>;
};
const sent: unknown[] = [];
let guardRef: ReturnType<typeof useOrderInvoiceSyncGuard>;
// The page's save: one PATCH body per call, with the guard's block spread in (like sentEdit.ack()).
const resave = jest.fn(() => sent.push({ items: ["typed"], ...guardRef.ack() }));

function Harness({
  invoices,
  editing = true,
  refusal = needReview,
}: {
  invoices: Inv[];
  editing?: boolean;
  refusal?: unknown;
}) {
  const guard = useOrderInvoiceSyncGuard({ id: "ord-1", invoices }, editing, resave);
  guardRef = guard;
  const [owned, setOwned] = React.useState<string>("");
  const fail = (err: unknown) => setOwned(`${guard.capture(err)}/${guard.ownsToast(err)}`);
  return (
    <div>
      <button onClick={() => fail(refusal)}>save</button>
      <button onClick={() => fail(stale)}>combined refused</button>
      <button onClick={() => fail(overpay)}>other refusal</button>
      <button onClick={() => fail(unitAware)}>unit aware</button>
      <input aria-label="typed edit" defaultValue="" />
      <span data-testid="owned">{owned}</span>
      {guard.node}
    </div>
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  sent.length = 0;
  mockRole = "OPERATOR";
  mockPatch.mockResolvedValue({
    data: { dryRun: true, invoicePreview: PREVIEW, wouldRefuse: null },
  });
});

describe("useOrderInvoiceSyncGuard (B1659 PR-C2)", () => {
  it("C2-9: a refused staff save opens the sheet in place on the draft, with the fixed copy behind it", () => {
    render(
      <Harness
        invoices={[
          { id: "inv-v", status: "VOID" },
          { id: "inv-1", status: "DRAFT" },
        ]}
      />,
    );
    fireEvent.click(screen.getByText("save"));
    expect(screen.getByTestId("owned")).toHaveTextContent("true/true");
    expect(screen.getByTestId("ufo-sheet")).toHaveTextContent("inv-1");
    const notice = screen.getByTestId("order-invoice-sync-notice");
    expect(notice).toHaveTextContent(
      "Not saved. This order's invoice doesn't match its items, so this change can't reach it.",
    );
    expect(notice).not.toHaveTextContent("RAW SERVER TEXT");
    fireEvent.click(screen.getByText("close sheet"));
    expect(screen.queryByTestId("ufo-sheet")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Update from order" }));
    expect(screen.getByTestId("ufo-sheet")).toBeInTheDocument();
  });

  it("C2b: the 409's invoicePreview opens the sheet in place, total-first, from the body (no second request)", () => {
    render(<Harness invoices={[{ id: "inv-1", status: "DRAFT" }]} />);
    fireEvent.click(screen.getByText("save"));
    expect(screen.getByTestId("ufo-edit-preview")).toHaveTextContent("inv-1");
    expect(mockPatch).not.toHaveBeenCalled();
  });

  it("C2b: a dry run re-sends the refused edit's own body with the dryRun block, and nothing is saved", async () => {
    render(<Harness invoices={[{ id: "inv-1", status: "DRAFT" }]} />);
    fireEvent.click(screen.getByText("save"));
    fireEvent.click(screen.getByText("dry run"));
    expect(mockPatch).toHaveBeenCalledTimes(1);
    expect(mockPatch).toHaveBeenCalledWith("/orders/ord-1/items", {
      ...REFUSED_BODY,
      invoiceUpdate: {
        invoiceId: "inv-1",
        choices: { "order:oi-1": "KEEP_INVOICE" },
        dryRun: true,
      },
    });
    expect(resave).not.toHaveBeenCalled();
  });

  it("C2-10: Update invoice and save sends ONE order save carrying the typed items and the invoiceUpdate block", () => {
    render(<Harness invoices={[{ id: "inv-1", status: "DRAFT" }]} />);
    fireEvent.click(screen.getByText("save"));
    fireEvent.click(screen.getByRole("button", { name: "Update invoice and save" }));
    expect(resave).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([
      {
        items: ["typed"],
        invoiceUpdate: { ...BLOCK, invoiceId: "inv-1" },
        restrictionOverrides: REFUSED_BODY.restrictionOverrides,
        warningHash: "hash-1",
      },
    ]);
    // A later plain save carries no block.
    resave();
    expect(sent[1]).toEqual({ items: ["typed"] });
  });

  it("the confirm carries the refused edit's restriction acknowledgement with the block (dry run = confirm)", () => {
    render(<Harness invoices={[{ id: "inv-1", status: "DRAFT" }]} />);
    fireEvent.click(screen.getByText("save"));
    fireEvent.click(screen.getByRole("button", { name: "Update invoice and save" }));
    expect(sent[0]).toEqual({
      items: ["typed"],
      invoiceUpdate: { ...BLOCK, invoiceId: "inv-1" },
      restrictionOverrides: REFUSED_BODY.restrictionOverrides,
      warningHash: "hash-1",
    });
  });

  it("the sheet shows Saving… after the commit, until the save answers", () => {
    render(<Harness invoices={[{ id: "inv-1", status: "DRAFT" }]} />);
    fireEvent.click(screen.getByText("save"));
    expect(screen.getByTestId("ufo-busy")).toHaveTextContent("false");
    fireEvent.click(screen.getByRole("button", { name: "Update invoice and save" }));
    expect(screen.getByTestId("ufo-busy")).toHaveTextContent("true");
    fireEvent.click(screen.getByText("combined refused"));
    expect(screen.getByTestId("ufo-busy")).toHaveTextContent("false");
  });

  it("another refusal of the combined save closes the sheet so its own notice is seen", () => {
    render(<Harness invoices={[{ id: "inv-1", status: "DRAFT" }]} />);
    fireEvent.click(screen.getByText("save"));
    fireEvent.click(screen.getByRole("button", { name: "Update invoice and save" }));
    fireEvent.click(screen.getByText("other refusal"));
    expect(screen.getByTestId("owned")).toHaveTextContent("false/false");
    expect(screen.queryByTestId("ufo-sheet")).not.toBeInTheDocument();
  });

  it("units_v1: a combined save refused UNIT_AWARE_LINE stays on the open sheet, which shows the words", () => {
    render(<Harness invoices={[{ id: "inv-1", status: "DRAFT" }]} />);
    fireEvent.click(screen.getByText("save"));
    fireEvent.click(screen.getByRole("button", { name: "Update invoice and save" }));
    fireEvent.click(screen.getByText("unit aware"));
    expect(screen.getByTestId("owned")).toHaveTextContent("true/true");
    expect(screen.getByTestId("ufo-sheet")).toBeInTheDocument();
    expect(screen.getByTestId("ufo-error")).toHaveTextContent("UNIT_AWARE_LINE");
  });

  it("C2-11: a refused combined save keeps the sheet open and hands it the code", () => {
    render(<Harness invoices={[{ id: "inv-1", status: "DRAFT" }]} />);
    fireEvent.click(screen.getByText("save"));
    fireEvent.click(screen.getByRole("button", { name: "Update invoice and save" }));
    fireEvent.click(screen.getByText("combined refused"));
    expect(screen.getByTestId("owned")).toHaveTextContent("true/true");
    expect(screen.getByTestId("ufo-sheet")).toBeInTheDocument();
    expect(screen.getByTestId("ufo-error")).toHaveTextContent("UPDATE_FROM_ORDER_STALE");
  });

  it("O-09: with no preview to review (no single draft), the next step is Open invoice, a working link", () => {
    render(
      <Harness
        refusal={needReviewNoPreview}
        invoices={[
          { id: "inv-1", status: "SENT" },
          { id: "inv-2", status: "DRAFT", invoiceNumber: "INV-2026-10" },
          { id: "inv-3", status: "DRAFT", invoiceNumber: "INV-2026-9" },
        ]}
      />,
    );
    fireEvent.click(screen.getByText("save"));
    expect(screen.queryByTestId("ufo-sheet")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Update from order" })).not.toBeInTheDocument();
    // Several drafts: no single one to update in place, so the link opens the newest draft by number (10 after 9), not the sent invoice.
    expect(screen.getByRole("link", { name: "Open invoice" })).toHaveAttribute(
      "href",
      "/invoices/inv-2",
    );
  });

  it("O-01/O-17: with no preview, staff get the keep-your-edits words and Open invoice opens in a new tab", () => {
    render(<Harness refusal={needReviewNoPreview} invoices={[{ id: "inv-1", status: "DRAFT" }]} />);
    fireEvent.change(screen.getByLabelText("typed edit"), { target: { value: "12 cases" } });
    fireEvent.click(screen.getByText("save"));
    expect(screen.getByTestId("order-invoice-sync-notice")).toHaveTextContent(
      "This order's invoice doesn't match it, so your changes aren't saved yet. Open the invoice, choose Update from order, then come back and save. Your changes stay here.",
    );
    const link = screen.getByRole("link", { name: "Open invoice" });
    expect(link).toHaveAttribute("href", "/invoices/inv-1");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", expect.stringContaining("noopener"));
    expect(screen.getByLabelText("typed edit")).toHaveValue("12 cases");
  });

  // lens-1644 W-2 / lens-1636 note 12: the combined confirm is offered only for a preview the sheet will take. A preview whose
  // own refusal is set (BATCH, PAYMENT, CITED...) gets the invoice-itself words, Close and Open invoice, and never the sheet.
  const CHANGE_INVOICE_WORDS =
    "Not saved. Changes to this order can't reach its invoices. Make the change on the invoice itself.";
  it("W-2: a 409 whose invoicePreview.refusal is set shows no combined confirm, only the invoice-itself words", () => {
    render(
      <Harness
        refusal={{
          config: { data: JSON.stringify(REFUSED_BODY) },
          response: {
            status: 409,
            data: {
              code: "ORDER_INVOICES_NEED_REVIEW",
              message: "RAW SERVER TEXT",
              invoicePreview: { ...PREVIEW, refusal: { reason: "BATCH", nextStep: null } },
            },
          },
        }}
        invoices={[{ id: "inv-1", status: "DRAFT" }]}
      />,
    );
    fireEvent.change(screen.getByLabelText("typed edit"), { target: { value: "12 cases" } });
    fireEvent.click(screen.getByText("save"));
    expect(screen.queryByTestId("ufo-sheet")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Update from order" })).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Update invoice and save" }),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("order-invoice-sync-notice")).toHaveTextContent(CHANGE_INVOICE_WORDS);
    expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open invoice" })).toHaveAttribute(
      "href",
      "/invoices/inv-1",
    );
    expect(screen.getByLabelText("typed edit")).toHaveValue("12 cases");
  });

  it("note 12: a 409 that names nextStep CHANGE_INVOICE (no preview) gets the same words, the named invoice and Close", () => {
    render(
      <Harness
        refusal={{
          response: {
            status: 409,
            data: {
              code: "ORDER_INVOICES_NEED_REVIEW",
              message: "RAW SERVER TEXT",
              nextStep: "CHANGE_INVOICE",
              invoiceId: "inv-2",
            },
          },
        }}
        invoices={[
          { id: "inv-1", status: "SENT" },
          { id: "inv-2", status: "DRAFT" },
        ]}
      />,
    );
    fireEvent.click(screen.getByText("save"));
    expect(screen.getByTestId("order-invoice-sync-notice")).toHaveTextContent(CHANGE_INVOICE_WORDS);
    expect(screen.getByRole("link", { name: "Open invoice" })).toHaveAttribute(
      "href",
      "/invoices/inv-2",
    );
    expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();
  });

  // R-1577 must-fix: the server names the offending invoice; the browser's own pick is only the fallback.
  const namedRefusal = (invoiceId: string) => ({
    response: {
      status: 409,
      data: { code: "ORDER_INVOICES_NEED_REVIEW", message: "RAW SERVER TEXT", invoiceId },
    },
  });

  it("R-1577: a clean DRAFT beside a SENT invoice that holds the line: the link and the words follow the 409's invoice", () => {
    render(
      <Harness
        refusal={namedRefusal("inv-sent")}
        invoices={[
          { id: "inv-clean", status: "DRAFT" },
          { id: "inv-sent", status: "SENT" },
        ]}
      />,
    );
    fireEvent.click(screen.getByText("save"));
    const notice = screen.getByTestId("order-invoice-sync-notice");
    expect(notice).toHaveTextContent("has already been issued");
    expect(screen.getByRole("link", { name: "Open invoice" })).toHaveAttribute(
      "href",
      "/invoices/inv-sent",
    );
  });

  it("R-1577: the 409 names one of several drafts: the link opens that draft, with the keep-your-edits words", () => {
    render(
      <Harness
        refusal={namedRefusal("inv-2")}
        invoices={[
          { id: "inv-1", status: "DRAFT" },
          { id: "inv-2", status: "DRAFT" },
        ]}
      />,
    );
    fireEvent.click(screen.getByText("save"));
    expect(screen.getByTestId("order-invoice-sync-notice")).toHaveTextContent(
      "your changes aren't saved yet",
    );
    expect(screen.getByRole("link", { name: "Open invoice" })).toHaveAttribute(
      "href",
      "/invoices/inv-2",
    );
  });

  it("R-1577: a named invoice the order read does not list is still the link; the words stay general", () => {
    render(
      <Harness refusal={namedRefusal("inv-x")} invoices={[{ id: "inv-sent", status: "SENT" }]} />,
    );
    fireEvent.click(screen.getByText("save"));
    expect(screen.getByTestId("order-invoice-sync-notice")).toHaveTextContent(
      "your changes aren't saved yet",
    );
    expect(screen.getByRole("link", { name: "Open invoice" })).toHaveAttribute(
      "href",
      "/invoices/inv-x",
    );
  });

  it.each(["DRIVER", "CUSTOMER"])(
    "C2-9: as %s no sheet opens and the global toast keeps it",
    (role) => {
      mockRole = role;
      render(<Harness invoices={[{ id: "inv-1", status: "DRAFT" }]} />);
      fireEvent.click(screen.getByText("save"));
      expect(screen.getByTestId("owned")).toHaveTextContent("false/false");
      expect(screen.queryByTestId("ufo-sheet")).not.toBeInTheDocument();
    },
  );

  it("is not ours outside edit mode: the global toast keeps it", () => {
    render(<Harness invoices={[{ id: "inv-1", status: "DRAFT" }]} editing={false} />);
    fireEvent.click(screen.getByText("save"));
    expect(screen.getByTestId("owned")).toHaveTextContent("false/false");
    expect(screen.queryByTestId("order-invoice-sync-notice")).not.toBeInTheDocument();
  });
});

/**
 * SA chair ruling 12-04: a refused staff edit on an order whose invoice is SENT or paid (no live draft) gets its own
 * fixed words and the Open invoice link; a credit memo only covers items taken off, and a paid invoice is never offered
 * a void. A live draft keeps today's words and the sheet. Drivers and buyers keep the global toast.
 */
const NOTICE_SENT =
  "Not saved. This order's invoice has already been issued, so this change can't reach it. Open the invoice to void it or make a credit memo, then save again.";
const NOTICE_PAID =
  "Not saved. This order's invoice already has a payment, so this change can't reach it. Open the invoice to make a credit memo or move the payment.";

describe("useOrderInvoiceSyncGuard, a save that never went out (B1659 PR-C2b)", () => {
  it("the button does not stick on Saving when the page's save returned before sending", () => {
    resave.mockImplementationOnce(() => undefined as never); // latch held, locked line, missing reason, nothing to save...
    render(<Harness invoices={[{ id: "inv-1", status: "DRAFT" }]} />);
    fireEvent.click(screen.getByText("save"));
    fireEvent.click(screen.getByRole("button", { name: "Update invoice and save" }));
    expect(resave).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([]);
    expect(screen.getByTestId("ufo-busy")).toHaveTextContent("false");
  });

  it("while the save is running the sheet says so (it did send)", () => {
    render(<Harness invoices={[{ id: "inv-1", status: "DRAFT" }]} />);
    fireEvent.click(screen.getByText("save"));
    fireEvent.click(screen.getByRole("button", { name: "Update invoice and save" }));
    expect(sent).toHaveLength(1);
    expect(screen.getByTestId("ufo-busy")).toHaveTextContent("true");
  });

  it("with no preview to review, Open invoice goes to the order's draft, not just its first live invoice", () => {
    render(
      <Harness
        invoices={[
          { id: "inv-old", status: "PAID" },
          { id: "inv-d", status: "DRAFT" },
        ]}
        refusal={needReviewNoPreview}
      />,
    );
    fireEvent.click(screen.getByText("save"));
    expect(screen.getByRole("link", { name: "Open invoice" })).toHaveAttribute(
      "href",
      "/invoices/inv-d",
    );
  });
});

describe("useOrderInvoiceSyncGuard, WRITTEN_OFF invoices (B1659 PR-C2b)", () => {
  it("written off with a payment takes the paid words", () => {
    render(
      <Harness
        invoices={[{ id: "inv-w", status: "WRITTEN_OFF", payments: [{ id: "p1" }] }]}
        refusal={needReviewNoPreview}
      />,
    );
    fireEvent.click(screen.getByText("save"));
    expect(screen.getByTestId("order-invoice-sync-notice").querySelector("p")?.textContent).toBe(
      NOTICE_PAID,
    );
  });

  it("written off with no payment keeps the no-preview words: neither 'has a payment' nor 'void it' is true for it", () => {
    render(
      <Harness invoices={[{ id: "inv-w", status: "WRITTEN_OFF" }]} refusal={needReviewNoPreview} />,
    );
    fireEvent.click(screen.getByText("save"));
    expect(screen.getByTestId("order-invoice-sync-notice")).toHaveTextContent(
      "your changes aren't saved yet",
    );
  });
});

describe("useOrderInvoiceSyncGuard, SENT and PAID invoices (B1659 PR-C2b)", () => {
  const refuse = () => fireEvent.click(screen.getByText("save"));
  const noteText = () =>
    screen.getByTestId("order-invoice-sync-notice").querySelector("p")?.textContent;

  it.each(["SENT", "VIEWED", "OVERDUE"])(
    "%s, no draft: the sent words and a working Open invoice link",
    (status) => {
      render(<Harness invoices={[{ id: "inv-9", status }]} refusal={needReviewNoPreview} />);
      refuse();
      expect(noteText()).toBe(NOTICE_SENT);
      expect(screen.getByRole("link", { name: "Open invoice" })).toHaveAttribute(
        "href",
        "/invoices/inv-9",
      );
      expect(screen.queryByTestId("ufo-sheet")).not.toBeInTheDocument();
    },
  );

  it.each(["PAID", "PARTIAL"])("%s, no draft: the paid words", (status) => {
    render(<Harness invoices={[{ id: "inv-9", status }]} refusal={needReviewNoPreview} />);
    refuse();
    expect(noteText()).toBe(NOTICE_PAID);
  });

  it("any payment on the invoice counts as paid", () => {
    render(
      <Harness
        invoices={[{ id: "inv-9", status: "SENT", payments: [{ id: "p1" }] }]}
        refusal={needReviewNoPreview}
      />,
    );
    refuse();
    expect(noteText()).toBe(NOTICE_PAID);
  });

  it("a sent and a paid invoice: the paid words, and the link opens the paid invoice", () => {
    render(
      <Harness
        invoices={[
          { id: "inv-s", status: "SENT" },
          { id: "inv-p", status: "PAID" },
        ]}
        refusal={needReviewNoPreview}
      />,
    );
    refuse();
    expect(noteText()).toBe(NOTICE_PAID);
    expect(screen.getByRole("link", { name: "Open invoice" })).toHaveAttribute(
      "href",
      "/invoices/inv-p",
    );
  });

  it("a live draft wins: today's words and the sheet, even beside a paid invoice", () => {
    render(
      <Harness
        invoices={[
          { id: "inv-p", status: "PAID" },
          { id: "inv-1", status: "DRAFT" },
        ]}
      />,
    );
    refuse();
    expect(noteText()).toContain("doesn't match its items");
    expect(screen.getByTestId("ufo-sheet")).toBeInTheDocument();
  });

  it("a void invoice is ignored: the no-preview words", () => {
    render(<Harness invoices={[{ id: "inv-v", status: "VOID" }]} refusal={needReviewNoPreview} />);
    refuse();
    expect(noteText()).toContain("your changes aren't saved yet");
  });

  it.each(["DRIVER", "CUSTOMER"])(
    "as %s the fixed words never show; the global toast keeps it",
    (role) => {
      mockRole = role;
      render(
        <Harness invoices={[{ id: "inv-9", status: "SENT" }]} refusal={needReviewNoPreview} />,
      );
      refuse();
      expect(screen.getByTestId("owned")).toHaveTextContent("false/false");
      expect(screen.queryByTestId("order-invoice-sync-notice")).not.toBeInTheDocument();
    },
  );
});
