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
jest.mock("@/lib/barcode-resolve", () => ({
  resolveProductByCode: async () => ({
    product: mockProduct,
    source: "barcode",
    matches: [mockProduct],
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
const ALREADY = "This restock is saved. It was counted once.";
const TAKEN_OUT =
  "This restock was saved. Since then, someone took stock of this product out by hand. If your goods aren't in the current stock, press Record restock again to add them.";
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

  it("W-6 somebody took stock out since: the window stays, says it, and the next press counts", async () => {
    mockPost.mockRejectedValueOnce(lost);
    mockPost.mockResolvedValueOnce({ data: { id: "m-1", replayed: true, takenOut: true } });
    const { onClose, qty } = await openWindow();
    await press(1);
    await press(2);
    expect(await screen.findByRole("alert")).toHaveTextContent(TAKEN_OUT);
    expect(screen.queryByText(ALREADY)).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(qty).toHaveValue(3);
    await press(3);
    expect(keyOf(1)).toBe(keyOf(0));
    expect(keyOf(2)).toEqual(expect.any(String));
    expect(keyOf(2)).not.toBe(keyOf(1));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(TAKEN_OUT)).toBeNull();
  });

  it("a repeat says the earlier restock was saved and closes the window", async () => {
    mockPost.mockRejectedValueOnce(lost);
    mockPost.mockResolvedValueOnce({ data: { id: "m-1", replayed: true } });
    const { onClose } = await openWindow();
    await press(1);
    await press(2);
    expect(await screen.findByText(ALREADY)).toBeInTheDocument();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
