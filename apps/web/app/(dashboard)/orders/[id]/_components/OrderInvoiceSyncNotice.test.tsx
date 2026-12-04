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
jest.mock("@/lib/auth-context", () => ({
  useOptionalAuth: () => ({ user: { role: mockRole } }),
}));
jest.mock("../../../invoices/[id]/_components/UpdateFromOrderSheet", () => ({
  UpdateFromOrderSheet: (p: {
    open: boolean;
    invoiceId: string;
    commitLabel?: string;
    onCommit?: (b: unknown) => void;
    onClose: () => void;
    error?: { response?: { data?: { code?: string } } } | null;
  }) =>
    p.open ? (
      <div data-testid="ufo-sheet">
        {p.invoiceId}
        <span data-testid="ufo-error">{p.error?.response?.data?.code ?? ""}</span>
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
const needReview = {
  response: {
    status: 409,
    data: { code: "ORDER_INVOICES_NEED_REVIEW", message: "RAW SERVER TEXT" },
  },
};
const stale = { response: { status: 409, data: { code: "UPDATE_FROM_ORDER_STALE" } } };
type Inv = { id: string; status: string };
const sent: unknown[] = [];
let guardRef: ReturnType<typeof useOrderInvoiceSyncGuard>;
// The page's save: one PATCH body per call, with the guard's block spread in (like sentEdit.ack()).
const resave = jest.fn(() => sent.push({ items: ["typed"], ...guardRef.ack() }));

function Harness({ invoices, editing = true }: { invoices: Inv[]; editing?: boolean }) {
  const guard = useOrderInvoiceSyncGuard({ invoices }, editing, resave);
  guardRef = guard;
  const [owned, setOwned] = React.useState<string>("");
  const fail = (err: unknown) => setOwned(`${guard.capture(err)}/${guard.ownsToast(err)}`);
  return (
    <div>
      <button onClick={() => fail(needReview)}>save</button>
      <button onClick={() => fail(stale)}>combined refused</button>
      <span data-testid="owned">{owned}</span>
      {guard.node}
    </div>
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  sent.length = 0;
  mockRole = "OPERATOR";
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

  it("C2-10: Update invoice and save sends ONE order save carrying the typed items and the invoiceUpdate block", () => {
    render(<Harness invoices={[{ id: "inv-1", status: "DRAFT" }]} />);
    fireEvent.click(screen.getByText("save"));
    fireEvent.click(screen.getByRole("button", { name: "Update invoice and save" }));
    expect(resave).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([{ items: ["typed"], invoiceUpdate: { ...BLOCK, invoiceId: "inv-1" } }]);
    // A later plain save carries no block.
    resave();
    expect(sent[1]).toEqual({ items: ["typed"] });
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

  it("O-09: with no single draft to update, the next step is Open invoice, a working link", () => {
    render(
      <Harness
        invoices={[
          { id: "inv-1", status: "SENT" },
          { id: "inv-2", status: "DRAFT" },
          { id: "inv-3", status: "DRAFT" },
        ]}
      />,
    );
    fireEvent.click(screen.getByText("save"));
    expect(screen.queryByTestId("ufo-sheet")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Update from order" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open invoice" })).toHaveAttribute(
      "href",
      "/invoices/inv-1",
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
