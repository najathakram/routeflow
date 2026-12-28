import * as React from "react";
import type { QueryClient } from "@tanstack/react-query";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import { queryClientWithGlobalErrorToast } from "@/test-utils/global-error-toast";
import { QuickRestockModal } from "./QuickRestockModal";

/** W-3289: Record restock pressed again after a lost answer must send the same Idempotency-Key, so it counts once. */

const mockPost = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    post: (...a: unknown[]) => mockPost(...a),
    get: jest.fn().mockResolvedValue({ data: { data: [] } }),
  },
}));
jest.mock("@/components/BarcodeScannerButton", () => ({
  BarcodeScannerButton: ({ onScan }: { onScan: (code: string) => void }) => (
    <button type="button" onClick={() => onScan("123")}>
      Scan barcode
    </button>
  ),
}));
const mockProduct: React.ComponentProps<typeof QuickRestockModal>["products"][number] & {
  sku: string;
} = { id: "p-1", name: "Acme Cola", sku: "AC-1", unit: "each", currentStock: 7 };
let mockScanned = mockProduct;
jest.mock("@/lib/barcode-resolve", () => ({
  resolveProductByCode: async () => ({
    product: mockScanned,
    source: "barcode",
    matches: [mockScanned],
  }),
  archivedMessage: () => "archived",
}));

/** Opens the window, picks the product and types 3 at 2.00. */
async function openWindow(onClose = jest.fn(), queryClient?: QueryClient, product = mockProduct) {
  const view = renderWithProviders(
    <QuickRestockModal suppliers={[]} products={[product]} onClose={onClose} />,
    { queryClient },
  );
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: /scan barcode/i }));
  });
  await screen.findByText(/current stock/i);
  const [qty, cost] = document.querySelectorAll<HTMLInputElement>("input[type=number]");
  fireEvent.change(qty, { target: { value: "3" } });
  fireEvent.change(cost, { target: { value: "2" } });
  return { ...view, onClose, qty };
}
const form = () =>
  screen.getByRole("button", { name: /record restock/i }).closest("form") as HTMLFormElement;
const press = async (sent: number) => {
  await act(async () => void fireEvent.submit(form()));
  await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(sent));
};
const keyOf = (n: number): string | undefined =>
  (mockPost.mock.calls[n][2] as { headers?: Record<string, string> } | undefined)?.headers?.[
    "Idempotency-Key"
  ];
const lost = Object.assign(new Error("Network Error"), { isAxiosError: true, code: "ERR_NETWORK" });

beforeEach(() => {
  mockPost.mockReset();
  mockScanned = mockProduct;
  mockPost.mockResolvedValue({ data: { id: "m-1" } });
});

describe("W-3289 Quick restock after a lost answer", () => {
  it("the second press sends the same key and contents, and then the window closes", async () => {
    mockPost.mockRejectedValueOnce(lost);
    const { onClose } = await openWindow();
    await press(1);
    expect(onClose).not.toHaveBeenCalled();
    await press(2);
    expect(screen.queryByText(ALREADY)).toBeNull(); // a first save never says so
    expect(keyOf(0)).toEqual(expect.any(String));
    expect(keyOf(1)).toBe(keyOf(0));
    expect(mockPost.mock.calls[1][1]).toEqual(mockPost.mock.calls[0][1]);
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("changed to 12 after a lost answer: the new stock shows, what was typed stays, 12 is sent and the window closes", async () => {
    mockPost.mockRejectedValueOnce(lost);
    const { onClose, qty, rerender } = await openWindow();
    await press(1);
    rerender(
      <QuickRestockModal
        suppliers={[]}
        products={[{ ...mockProduct, currentStock: 10 }]}
        onClose={onClose}
      />,
    );
    expect(screen.getByText(/current stock/i)).toHaveTextContent("10");
    expect(qty).toHaveValue(3);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.change(qty, { target: { value: "12" } });
    await press(2);
    expect(mockPost.mock.calls[1][1]).toMatchObject({ quantity: 12, unitCost: 2 });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("a boxed product sends its boxes and pieces, and the same key again after a lost answer", async () => {
    mockPost.mockRejectedValueOnce(lost);
    const { onClose } = await openWindow(jest.fn(), undefined, { ...mockProduct, unitsPerBox: 12 });
    const [boxes, pieces, cost] = document.querySelectorAll<HTMLInputElement>("input[type=number]");
    fireEvent.change(boxes, { target: { value: "2" } });
    fireEvent.change(pieces, { target: { value: "0" } });
    fireEvent.change(cost, { target: { value: "60" } });
    await press(1);
    await press(2);
    expect(mockPost.mock.calls[1][1]).toMatchObject({ boxes: 2, pieces: 0 });
    expect(mockPost.mock.calls[1][1]).not.toHaveProperty("quantity");
    expect(keyOf(1)).toBe(keyOf(0));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("two presses in one instant send one key", async () => {
    await openWindow();
    await act(async () => {
      fireEvent.submit(form());
      fireEvent.submit(form());
    });
    const keys = new Set(mockPost.mock.calls.map((_, n) => keyOf(n)));
    expect(keys.size).toBe(1);
    expect([...keys][0]).toEqual(expect.any(String));
  });

  it("the window opened again has a new key, so a wanted second restock counts", async () => {
    const first = await openWindow();
    await press(1);
    first.unmount();
    await openWindow();
    await press(2);
    expect(keyOf(1)).toEqual(expect.any(String));
    expect(keyOf(1)).not.toBe(keyOf(0));
  });
});

const UNSAVED =
  "We couldn't confirm that this restock was saved. Press Record restock again: the same entry counts only once. If you change it first, check the stock before you save.";
const ALREADY = /already saved/;
const said = (after: number, now: number) =>
  `This restock was already saved, so this press added nothing. Stock after it: ${after} each. Stock when you pressed again: ${now} each. If someone took your goods out by mistake or counted without them, or if this is a second delivery, close this window, open it again and enter them once more. Otherwise, just close it.`;
const repeat = (stockAfter: number, stockNow: number) => ({
  data: { id: "m-1", productId: "p-1", replayed: true, stockAfter: String(stockAfter), stockNow },
});
const refused = Object.assign(new Error("Request failed"), {
  response: { status: 400, data: { message: "no" } },
});

describe("W-3289 Quick restock: what the person reads", () => {
  it("after a lost answer the sentence shows once, and the general one doesn't", async () => {
    mockPost.mockRejectedValueOnce(lost);
    const general = jest.fn();
    await openWindow(jest.fn(), queryClientWithGlobalErrorToast(general));
    await press(1);
    expect(await screen.findByRole("alert")).toHaveTextContent(UNSAVED);
    expect(screen.getAllByText(UNSAVED)).toHaveLength(1);
    expect(general).not.toHaveBeenCalled();
  });

  it("an ordinary refusal reads as before", async () => {
    mockPost.mockRejectedValueOnce(refused);
    const general = jest.fn();
    await openWindow(jest.fn(), queryClientWithGlobalErrorToast(general));
    await press(1);
    await waitFor(() => expect(general).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(UNSAVED)).toBeNull();
    expect(screen.queryByText(ALREADY)).toBeNull();
  });

  it.each([
    [10, 12],
    [10, 10],
  ])(
    "W-6 saved before, stock %i then and %i now: the window stays and says so, however often it is pressed; the same goods again need a new window",
    async (after, now) => {
      mockPost.mockRejectedValueOnce(lost).mockResolvedValue(repeat(after, now));
      const { onClose, qty, unmount } = await openWindow();
      await press(1);
      for (const sent of [2, 3, 4]) {
        await press(sent);
        await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(said(after, now)));
      }
      expect(screen.queryByText(/counted once/i)).toBeNull();
      expect(screen.queryByText(/current stock/i)).toBeNull();
      expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
      expect(onClose).not.toHaveBeenCalled();
      expect(qty).toHaveValue(3);
      expect(keyOf(0)).toEqual(expect.any(String));
      expect(new Set([0, 1, 2, 3].map(keyOf)).size).toBe(1);
      unmount();
      await openWindow();
      await press(5);
      expect(mockPost.mock.calls[4][1]).toEqual(mockPost.mock.calls[0][1]);
      expect(keyOf(4)).toEqual(expect.any(String));
      expect(keyOf(4)).not.toBe(keyOf(0));
    },
  );

  it("W-7: 3 lost, 5 lost, 3 again: the window says 10 and 15, also on the next press; 4 is then sent and it closes", async () => {
    mockPost.mockRejectedValueOnce(lost).mockRejectedValueOnce(lost);
    mockPost.mockResolvedValueOnce(repeat(10, 15)).mockResolvedValueOnce(repeat(10, 15));
    const { onClose, qty } = await openWindow();
    await press(1);
    fireEvent.change(qty, { target: { value: "5" } });
    await press(2);
    fireEvent.change(qty, { target: { value: "3" } });
    await press(3);
    expect((await screen.findByRole("alert")).textContent).toBe(said(10, 15));
    expect(onClose).not.toHaveBeenCalled();
    await press(4);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(said(10, 15)));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.change(qty, { target: { value: "4" } });
    await press(5);
    expect(mockPost.mock.calls.map((c) => c[1].quantity)).toEqual([3, 5, 3, 3, 4]);
    expect(new Set([0, 1, 2, 3, 4].map(keyOf)).size).toBe(1);
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("W-8: another product picked after a repeat: the text is gone, its own stock shows", async () => {
    mockPost.mockResolvedValueOnce(repeat(10, 12));
    const { rerender, onClose } = await openWindow();
    await press(1);
    expect(await screen.findByText(ALREADY)).toBeInTheDocument();
    mockScanned = { ...mockProduct, id: "p-2", name: "Acme Tea", currentStock: 40 };
    rerender(
      <QuickRestockModal suppliers={[]} products={[mockProduct, mockScanned]} onClose={onClose} />,
    );
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: /scan/i })));
    await waitFor(() => expect(screen.queryByText(ALREADY)).toBeNull());
    expect(screen.getByText(/current stock/i)).toHaveTextContent("Current stock: 40 each");
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
  });

  it("W-9: another product, then the first one again: the text is back and says when its figure was read", async () => {
    mockPost.mockResolvedValue(repeat(10, 10));
    const { rerender, onClose } = await openWindow();
    await press(1);
    const tea = { ...mockProduct, id: "p-2", name: "Acme Tea", currentStock: 40 };
    rerender(<QuickRestockModal suppliers={[]} products={[mockProduct, tea]} onClose={onClose} />);
    const scan = async (product: typeof mockProduct) => {
      mockScanned = product;
      await act(async () => void fireEvent.click(screen.getByRole("button", { name: /scan/i })));
    };
    await scan(tea);
    await waitFor(() => expect(screen.queryByText(ALREADY)).toBeNull());
    await scan(mockProduct);
    expect((await screen.findByRole("alert")).textContent).toBe(said(10, 10));
    expect(document.body.textContent).not.toMatch(/stock now|current stock/i);
    await press(2);
    expect(mockPost.mock.calls[1][1]).toEqual(mockPost.mock.calls[0][1]);
    expect(keyOf(1)).toBe(keyOf(0));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(said(10, 10)));
    expect(onClose).not.toHaveBeenCalled();
  });
});
