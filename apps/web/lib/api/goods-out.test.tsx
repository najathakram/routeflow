import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { useGoodsOut } from "./goods-out";
import { useUpdateInvoice } from "./invoices";
import { useUpdateOrderItems } from "./orders";

/** W-3158: where a save moved another number than the note said, the save says its own (both pages' real save hooks). */
const mockGet = jest.fn();
const mockPatch = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (...a: unknown[]) => mockGet(...a),
    patch: (...a: unknown[]) => mockPatch(...a),
  },
}));
let mockDenied: string[] = [];
jest.mock("./my-permissions", () => ({
  ...jest.requireActual("./my-permissions"),
  useDeniedGroups: () => mockDenied,
}));

const goods = {
  productId: "p1",
  asked: 0,
  booked: 144,
  out: 144,
  kept: 144,
  back: 0,
  packed: false,
};
let bookedAfter = 144;
let saved = false;
let stockFails = false;

function Page({ kind, added }: { kind: "orders" | "invoices"; added: number }) {
  const line = { key: "n", id: "n", productId: "p1", name: "Acme Cola", pieces: added };
  const notes = useGoodsOut(`/${kind}/x1`, [], [line]);
  const order = useUpdateOrderItems();
  const invoice = useUpdateInvoice();
  const save = () =>
    kind === "orders"
      ? order.mutate({ id: "x1", items: [] })
      : invoice.mutate({ id: "x1", items: [] });
  return (
    <>
      <p>{notes[0]?.words}</p>
      <button onClick={save}>Save</button>
    </>
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  [mockDenied, bookedAfter, saved, stockFails] = [[], 144, false, false];
  mockGet.mockImplementation(async (url: string) => {
    if (url === "/orders/stock-availability") {
      if (stockFails)
        throw Object.assign(new Error("403"), { response: { status: 403, data: {} } });
      return { data: { allowOversell: true, items: [{ productId: "p1", availablePieces: 856 }] } };
    }
    return { data: [saved ? { ...goods, booked: bookedAfter } : goods] };
  });
  mockPatch.mockImplementation(async () => {
    saved = true;
    return { data: { id: "x1" } };
  });
});

describe.each(["orders", "invoices"] as const)("the %s page", (kind) => {
  const open = async (added: number, words: RegExp) => {
    renderWithProviders(<Page kind={kind} added={added} />);
    await screen.findByText(words);
  };
  const save = async () => {
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(mockGet.mock.calls.filter(([u]) => u === `/${kind}/x1/goods-out`)).toHaveLength(2),
    );
  };

  it("a return came in meanwhile: 48 left, not the 0 of the note", async () => {
    bookedAfter = 192;
    await open(48, /these 48 count as part of them\. Stock stays at 856\./);
    await save();
    expect(
      await screen.findByText("Saved. Acme Cola: 48 left your stock. The note said 0 would leave."),
    ).toBeInTheDocument();
  });

  it("the save put 24 back (goods answered as back), not the 0 of the note", async () => {
    bookedAfter = 120;
    await open(20, /these 20 count as part of them/);
    await save();
    expect(
      await screen.findByText(
        "Saved. Acme Cola: 24 went back to your stock. The note said 0 would leave.",
      ),
    ).toBeInTheDocument();
  });

  it("the save did what the note said: nothing more is said", async () => {
    bookedAfter = 200;
    await open(200, /Stock goes to 800\./);
    await save();
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText(/^Saved\./)).toBeNull();
  });

  it("Finance only: the sentence without the stock figure, and who can count", async () => {
    stockFails = true;
    mockDenied = ["ORDERS", "CATALOG"];
    await open(48, /^144 already left your stock/);
    expect(screen.getByText(/^144 already left your stock/)).toHaveTextContent(
      /^144 already left your stock for this order, and these 48 count as part of them\. If these are 48 more, ask an admin to lower the stock count by 48 after you save\.$/,
    );
  });
});
