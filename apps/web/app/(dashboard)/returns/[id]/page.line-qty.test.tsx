import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, within } from "@/test-utils/render";
import ReturnDetailPage from "./page";
import { seedSession } from "@/test-utils/session";
import type { Return } from "@/lib/api/returns";

/**
 * SA-1042 B9c. G-w4 (rule 11): the detail page shows a line item in its own unit, "200 pcs (1 Case)", and a pooled item with
 * "pcs". G-w5 / B976 (rule 12): the refund preview's UNIT_UNRESOLVED shows the mixed-unit copy, not "No refundable amount".
 */
jest.mock("next/navigation", () => ({ useParams: () => ({ id: "ret-1" }) }));
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn().mockResolvedValue({ data: {} }) },
}));

let mockReturn: Return | undefined;
jest.mock("@/lib/api/returns", () => ({
  useReturn: () => ({ data: mockReturn, isLoading: false, isError: false }),
  useApproveReturn: () => ({ mutate: jest.fn(), isPending: false }),
  useRejectReturn: () => ({ mutate: jest.fn(), isPending: false }),
  useMarkReturnInTransit: () => ({ mutate: jest.fn(), isPending: false }),
  useMarkReturnReceived: () => ({ mutate: jest.fn(), isPending: false }),
  useProcessRefund: () => ({ mutate: jest.fn(), isPending: false }),
  useCancelReturn: () => ({ mutate: jest.fn(), isPending: false }),
}));

const base = {
  id: "ret-1",
  returnNumber: "R-200",
  kind: "STANDARD",
  customerId: "c1",
  orderId: "o1",
  reason: "DAMAGED",
  notes: "",
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
} as unknown as Return;

const item = (over: Record<string, unknown>) => ({
  id: "i1",
  productId: "p-1",
  product: { id: "p-1", name: "Cola" },
  orderedQty: 400,
  qty: 200,
  ...over,
});

describe("W-3365: a change that already put the goods back", () => {
  const cutAt = "2026-12-28T18:00:00.000Z";
  const line = { unitLabel: null, unitsPerBox: null, boxes: null, pieces: null, qty: 7 };
  const sentences = (over: Record<string, unknown>) => {
    mockReturn = {
      ...base,
      items: [item({ id: "i1" }), item({ id: "i2" })],
      putBack: [
        { orderId: "o1", productId: "p-1", cutAt, line },
        { orderId: "o1", productId: "p-9", cutAt, line },
      ],
      ...over,
    } as unknown as Return;
    const { unmount } = renderWithProviders(<ReturnDetailPage />);
    const said = screen
      .queryAllByText(/changed and now shows/)
      .map((n) => `${n.textContent} ${n.nextSibling?.textContent}`);
    unmount();
    return said;
  };
  const note = (sale: string) =>
    `${sale} was changed and now shows 7 as delivered. The pieces taken off are already back on the shelf. If some are in this return, reject or cancel it and record only the others.`;

  it.each(["PENDING", "APPROVED", "IN_TRANSIT", "RECEIVED"])(
    "%s: said once per product, with what to do here",
    (status) => expect(sentences({ status })).toEqual([note("This order")]),
  );

  it("a driver's held return whose goods are from another order", () =>
    expect(
      sentences({
        kind: "INLINE",
        status: "RECEIVED",
        holdReason: "DRIVER_CAP",
        putBack: [{ orderId: "o-other", productId: "p-1", cutAt, line }],
      }),
    ).toEqual([note("Another order")]));

  it.each([
    ["refunded", { status: "REFUNDED" }],
    ["rejected", { status: "REJECTED" }],
    ["cancelled", { status: "CANCELLED" }],
    ["received and not held", { status: "RECEIVED", kind: "INLINE" }],
    ["a buyer's read, or an older server", { status: "PENDING", putBack: undefined }],
  ])("%s: nothing", (_n, over) => expect(sentences(over)).toEqual([]));
});

describe("return detail: what each returned line counts (SA-1042 B9c)", () => {
  it("G-w4: a line item reads in the line's own unit, a pooled item with pcs", () => {
    mockReturn = {
      ...base,
      status: "PENDING",
      items: [
        item({ id: "i1", line: { unitLabel: "Case", unitsPerBox: 200, boxes: 2, qty: 400 } }),
        item({
          id: "i2",
          product: { id: "p-2", name: "Chips" },
          productId: "p-2",
          orderedQty: 500,
          line: null,
        }),
      ],
    } as unknown as Return;
    renderWithProviders(<ReturnDetailPage />);
    const row = (name: string) =>
      screen.getAllByRole("row").find((r) => within(r).queryByText(name))!;
    expect(row("Cola").textContent).toContain("200 pcs (1 Case)");
    expect(row("Cola").textContent).toContain("400 pcs (2 Cases)"); // ordered, from the same line
    expect(row("Chips").textContent).toContain("200 pcs");
    expect(row("Chips").textContent).not.toContain("(");
  });

  it("A-8: the detail page reads a unit line in its word, a legacy line bare, a pooled item in pcs", () => {
    mockReturn = {
      ...base,
      status: "PENDING",
      items: [
        item({
          id: "i1",
          orderedQty: 10,
          qty: 2,
          line: { unitLabel: "Case", unitsPerBox: 1, boxes: null, pieces: null, qty: 10 },
        }),
        item({
          id: "i2",
          product: { id: "p-2", name: "Salt" },
          orderedQty: 10,
          qty: 2,
          line: { unitLabel: null, unitsPerBox: 12, boxes: null, pieces: null, qty: 10 },
        }),
        item({
          id: "i3",
          product: { id: "p-3", name: "Chips" },
          orderedQty: 10,
          qty: 2,
          line: null,
        }),
        item({
          id: "i4",
          product: { id: "p-4", name: "Nuts" },
          orderedQty: 30,
          qty: 14,
          line: { unitLabel: null, unitsPerBox: 12, boxes: null, pieces: 30, qty: 30 },
        }),
      ],
    } as unknown as Return;
    renderWithProviders(<ReturnDetailPage />);
    const cells = (name: string) =>
      within(screen.getAllByRole("row").find((r) => within(r).queryByText(name))!)
        .getAllByRole("cell")
        .map((c) => c.textContent);
    expect(cells("Cola").slice(1, 3)).toEqual(["2 Cases", "10 Cases"]);
    expect(cells("Salt").slice(1, 3)).toEqual(["2", "10"]);
    expect(cells("Chips").slice(1, 3)).toEqual(["2 pcs", "10 pcs"]);
    expect(cells("Nuts").slice(1, 3)).toEqual([
      "14 pcs (1 box + 2 pcs)",
      "30 pcs (2 boxes + 6 pcs)",
    ]);
  });

  it("G-w5 (B976): a UNIT_UNRESOLVED preview shows the mixed-unit copy in the Resolve dialog", async () => {
    mockReturn = {
      ...base,
      status: "RECEIVED",
      items: [],
      refundEstimate: 0,
      refundEstimateReason: "UNIT_UNRESOLVED",
    } as unknown as Return;
    renderWithProviders(<ReturnDetailPage />);
    await userEvent.click(screen.getAllByRole("button", { name: /resolve/i })[0]);
    expect(await screen.findByText(/sold in different units on this order/i)).toBeInTheDocument();
    expect(screen.queryByText("No refundable amount")).toBeNull();
  });
});

// REG-B1: the return actions are staff-only on the web, so these suites run as an operator.
beforeEach(() => seedSession("OPERATOR"));
afterEach(() => seedSession(null));
