import * as React from "react";
import type { QueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import { queryClientWithGlobalErrorToast } from "@/test-utils/global-error-toast";
import { countUnitOptions, stockWithWord } from "@/lib/product-count";
import { CountAdjustModal, type CountTarget } from "./CountAdjustModal";

/** W-3332: Save pressed again after a lost answer must send the same Idempotency-Key, so an adjustment counts once. */

const mockPost = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    post: (...a: unknown[]) => mockPost(...a),
    get: jest.fn().mockResolvedValue({ data: { data: [] } }),
  },
}));
jest.mock("@/lib/api/product-units", () => ({
  useUnitsEnabled: () => false,
  useProductUnits: () => ({ data: undefined }),
}));

const product = { id: "p-1", name: "Acme Cola", unit: "each", currentStock: 100 };
const UNSAVED =
  "We couldn't confirm that this adjustment was saved. Press Save again: the same entry counts only once. If you change it first, check the stock before you save.";
const UNSAVED_COUNT = UNSAVED.replace("this adjustment", "this count");
const ALREADY = /already saved/;
const options = countUnitOptions(product, null);
const lost = Object.assign(new Error("Network Error"), { isAxiosError: true, code: "ERR_NETWORK" });
const refused = Object.assign(new Error("Request failed"), {
  response: { status: 400, data: { message: "no" } },
});

beforeEach(() => {
  mockPost.mockReset();
  mockPost.mockResolvedValue({ data: { stockAfter: 90 } });
});

const amount = () => screen.getByLabelText(/^each\b/) as HTMLInputElement;
const type = (v: string) => fireEvent.change(amount(), { target: { value: v } });
const pick = (name: string) => fireEvent.click(screen.getByRole("radio", { name }));

/** Opens the window, on Adjust / Remove 10 (or Set count 10), reason chosen. */
function openWindow(
  mode: "Adjust" | "Set count" = "Adjust",
  queryClient?: QueryClient,
  counted: CountTarget = product,
) {
  const onClose = jest.fn();
  const view = renderWithProviders(<CountAdjustModal product={counted} onClose={onClose} />, {
    queryClient,
  });
  fireEvent.click(screen.getByRole("radio", { name: mode }));
  fireEvent.change(screen.getAllByRole("textbox")[0], { target: { value: "10" } });
  fireEvent.change(screen.getByLabelText(/reason/i), { target: { value: "DAMAGED" } });
  return { ...view, onClose };
}
const press = async (sent: number) => {
  await act(async () => void fireEvent.click(screen.getByRole("button", { name: /^save$/i })));
  await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(sent));
  await waitFor(() => expect(screen.getByRole("button", { name: /^save$/i })).not.toBeDisabled());
};
const keyOf = (n: number): string | undefined =>
  (mockPost.mock.calls[n][2] as { headers?: Record<string, string> } | undefined)?.headers?.[
    "Idempotency-Key"
  ];

describe("W-3332 Count or adjust after a lost answer", () => {
  it("W-1: the second press sends the same key and contents, and then the window closes", async () => {
    mockPost.mockRejectedValueOnce(lost);
    const { onClose } = openWindow();
    await press(1);
    expect(onClose).not.toHaveBeenCalled();
    await press(2);
    expect(keyOf(0)).toEqual(expect.any(String));
    expect(keyOf(1)).toBe(keyOf(0));
    expect(mockPost.mock.calls[1][1]).toEqual(mockPost.mock.calls[0][1]);
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it.each([
    [90, 100],
    [90, 90],
  ])(
    "W-2: saved before, stock %i then and %i now: the window stays and says so, however often it is pressed; the same again needs a new window",
    async (stockAfter, stockNow) => {
      mockPost.mockRejectedValueOnce(lost);
      mockPost.mockResolvedValue({
        data: { mode: "ADJUST", stockAfter, stockNow, replayed: true },
      });
      const { onClose, unmount } = openWindow();
      const said = () =>
        expect(screen.getByRole("alert").textContent).toBe(
          `This adjustment was already saved, so this press changed nothing. Stock after it: ${stockWithWord(stockAfter, options)}. Stock when you pressed again: ${stockWithWord(stockNow, options)}. If someone undid your change by mistake or counted without it, or if this is a second one, close this window, open it again and enter it once more. Otherwise, just close it.`,
        );
      await press(1);
      for (const sent of [2, 3, 4]) {
        await press(sent);
        await waitFor(said);
        expect(screen.queryByTestId("count-preview")).toBeNull();
      }
      expect(screen.queryByText(/stock updated|counted once/i)).toBeNull();
      expect(onClose).not.toHaveBeenCalled();
      expect(amount()).toHaveValue("10");
      expect(screen.queryByText("Cancel")).toBeNull();
      expect(screen.getByText("Close")).toBeInTheDocument();
      pick("Set count"); // not the text of a count
      expect(screen.queryByText(ALREADY)).toBeNull();
      expect(screen.getByText("Cancel")).toBeInTheDocument();
      pick("Adjust");
      expect(keyOf(0)).toEqual(expect.any(String));
      expect(new Set([0, 1, 2, 3].map(keyOf)).size).toBe(1);
      unmount();
      openWindow();
      await press(5);
      expect(mockPost.mock.calls[4][1]).toEqual(mockPost.mock.calls[0][1]);
      expect(keyOf(4)).toEqual(expect.any(String));
      expect(keyOf(4)).not.toBe(keyOf(0));
    },
  );

  it("W-2: after the message a changed number is previewed from the stock now, sent, and the window closes", async () => {
    mockPost.mockResolvedValueOnce({
      data: { mode: "ADJUST", stockAfter: 90, stockNow: 95, replayed: true },
    });
    const { onClose } = openWindow();
    await press(1);
    expect(screen.queryByTestId("count-preview")).toBeNull();
    type("12");
    expect(screen.getByTestId("count-preview")).toHaveTextContent("83");
    await press(2);
    expect(mockPost.mock.calls[1][1]).toMatchObject({ parts: [{ unit: null, quantity: 12 }] });
    expect(keyOf(1)).not.toBe(keyOf(0));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it.each<[string, () => unknown]>([
    ["Escape", () => fireEvent.keyDown(document.activeElement as Element, { key: "Escape" })],
    ["the X", () => fireEvent.click(screen.getByLabelText("Close"))],
    ["Close", () => fireEvent.click(screen.getByText("Close"))],
  ])(
    "W-7: a second click outside while Save runs, or under the message, doesn't close it; %s does",
    async (_name, close) => {
      mockPost.mockRejectedValueOnce(lost);
      let answer: (v: unknown) => void = () => undefined;
      mockPost.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
      const { onClose } = openWindow();
      await press(1);
      await new Promise((r) => setTimeout(r, 20)); // the window listens outside a moment after it opens
      await act(async () => void fireEvent.click(screen.getByRole("button", { name: /^save$/i })));
      await waitFor(() => expect(screen.queryByText(UNSAVED)).toBeNull());
      fireEvent.pointerDown(document.body);
      expect(onClose).not.toHaveBeenCalled();
      await act(async () =>
        answer({ data: { mode: "ADJUST", stockAfter: 90, stockNow: 90, replayed: true } }),
      );
      expect(await screen.findByText(ALREADY)).toBeInTheDocument();
      fireEvent.pointerDown(document.body);
      expect(onClose).not.toHaveBeenCalled();
      close();
      expect(onClose).toHaveBeenCalledTimes(1);
    },
  );

  it("W-7: before anything is sent a press outside closes it, as before", async () => {
    const { onClose } = openWindow();
    await new Promise((r) => setTimeout(r, 20));
    fireEvent.pointerDown(document.body);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("W-3: the new stock shows, what was typed and the sentence stay while typing, and 12 is sent", async () => {
    mockPost.mockRejectedValueOnce(lost);
    const general = jest.fn();
    const { onClose, rerender } = openWindow("Adjust", queryClientWithGlobalErrorToast(general));
    await press(1);
    expect(await screen.findByRole("alert")).toHaveTextContent(UNSAVED);
    expect(general).not.toHaveBeenCalled();
    rerender(<CountAdjustModal product={{ ...product, currentStock: 90 }} onClose={onClose} />);
    expect(amount()).toHaveValue("10");
    type("12");
    expect(screen.getByTestId("count-preview")).toHaveTextContent("90");
    expect(screen.getByRole("alert")).toHaveTextContent(UNSAVED);
    await press(2);
    expect(screen.queryByText(UNSAVED)).toBeNull();
    expect(mockPost.mock.calls[1][1]).toMatchObject({ parts: [{ unit: null, quantity: 12 }] });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("W-4: one window always sends the same key, after a save and a refusal too; a new window has a new one", async () => {
    mockPost.mockResolvedValueOnce({ data: { stockAfter: 90 } });
    mockPost.mockRejectedValueOnce(lost);
    mockPost.mockRejectedValueOnce(refused);
    const first = openWindow();
    for (const n of [1, 2, 3, 4]) await press(n);
    expect(new Set([0, 1, 2, 3].map(keyOf)).size).toBe(1);
    first.unmount();
    openWindow();
    await press(5);
    expect(keyOf(4)).toEqual(expect.any(String));
    expect(keyOf(4)).not.toBe(keyOf(0));
  });

  it("W-5: an ordinary refusal reads as before and clears on typing", async () => {
    mockPost.mockRejectedValueOnce(refused);
    openWindow();
    await press(1);
    expect(await screen.findByRole("alert")).not.toHaveTextContent(UNSAVED);
    type("12");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("W-5: a lost Set count says that the same entry counts only once, and a first save never says already saved", async () => {
    mockPost.mockRejectedValueOnce(lost);
    const { onClose } = openWindow("Set count");
    await press(1);
    expect(await screen.findByRole("alert")).toHaveTextContent(UNSAVED_COUNT);
    expect(screen.queryByTestId("count-preview")).toBeNull();
    type("12");
    await press(2);
    expect(screen.queryByText(ALREADY)).toBeNull();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("W-6: after a lost answer the stock is read again", async () => {
    mockPost.mockRejectedValueOnce(lost);
    const client = queryClientWithGlobalErrorToast(jest.fn());
    const reread = jest.spyOn(client, "invalidateQueries");
    openWindow("Adjust", client);
    await press(1);
    expect(reread.mock.calls.map(([f]) => f?.queryKey)).toEqual([["inventory"], ["products"]]);
  });
});

describe("W-3332 one key per contents last sent", () => {
  it("a Set count sent in between gives the same adjustment a new key", async () => {
    mockPost.mockRejectedValue(lost);
    openWindow();
    await press(1);
    pick("Set count");
    type("100");
    await press(2);
    pick("Adjust");
    type("10");
    await press(3);
    expect(mockPost.mock.calls[2][1]).toEqual(mockPost.mock.calls[0][1]);
    expect(keyOf(2)).not.toBe(keyOf(0));
  });

  it("an Add sent in between gives the same Remove a new key", async () => {
    mockPost.mockRejectedValue(lost);
    openWindow();
    await press(1);
    pick("Add");
    await press(2);
    pick("Remove");
    await press(3);
    expect(mockPost.mock.calls[2][1]).toEqual(mockPost.mock.calls[0][1]);
    expect(keyOf(2)).not.toBe(keyOf(0));
  });

  it("an entry changed and changed back without a press keeps its key", async () => {
    mockPost.mockRejectedValueOnce(lost);
    openWindow();
    await press(1);
    type("12");
    type("10");
    await press(2);
    expect(keyOf(1)).toBe(keyOf(0));
  });

  it("two presses in one instant send one key", async () => {
    openWindow();
    const form = screen.getByRole("button", { name: /^save$/i }).getAttribute("form") as string;
    await act(async () => {
      fireEvent.submit(document.getElementById(form) as HTMLElement);
      fireEvent.submit(document.getElementById(form) as HTMLElement);
    });
    await waitFor(() => expect(mockPost).toHaveBeenCalled());
    expect(new Set(mockPost.mock.calls.map((_, n) => keyOf(n))).size).toBe(1);
  });
});

describe("W-3332 what the window shows after a lost answer", () => {
  it.each([
    ["Adjust", "Set count", UNSAVED],
    ["Set count", "Adjust", UNSAVED_COUNT],
  ] as const)(
    "the sentence shows on %s, whose entry was lost, not on %s, and is back there",
    async (tab, other, sentence) => {
      mockPost.mockRejectedValueOnce(lost);
      openWindow(tab);
      await press(1);
      expect(await screen.findByRole("alert")).toHaveTextContent(sentence);
      pick(other);
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.getByTestId("count-preview")).toBeInTheDocument();
      pick(tab);
      expect(screen.getByRole("alert")).toHaveTextContent(sentence);
      expect(screen.queryByTestId("count-preview")).toBeNull();
    },
  );

  it("the unchanged entry is not previewed again; a changed one is", async () => {
    mockPost.mockRejectedValueOnce(lost);
    const { onClose, rerender } = openWindow();
    await press(1);
    rerender(<CountAdjustModal product={{ ...product, currentStock: 5 }} onClose={onClose} />);
    const shown = () => [
      screen.queryByTestId("count-preview"),
      screen.queryByTestId("count-below-zero"),
    ];
    expect(shown()).toEqual([null, null]);
    type("12");
    expect(shown()).not.toContain(null);
    type("10");
    expect(shown()).toEqual([null, null]);
  });

  it("a 502 without a code counts as no answer", async () => {
    mockPost.mockRejectedValueOnce(
      Object.assign(new Error("Request failed"), { response: { status: 502, data: {} } }),
    );
    openWindow();
    await press(1);
    expect(await screen.findByRole("alert")).toHaveTextContent(UNSAVED);
  });

  it("a 503 with a code is an answer and reads in its own words", async () => {
    mockPost.mockRejectedValueOnce(
      Object.assign(new Error("Request failed"), {
        response: { status: 503, data: { code: "LOCK_UNAVAILABLE" } },
      }),
    );
    openWindow();
    await press(1);
    expect(await screen.findByRole("alert")).toHaveTextContent("This is busy right now.");
    expect(screen.queryByText(UNSAVED)).toBeNull();
  });
});

describe("W-3420 Set count sent again after a lost answer", () => {
  const AGAIN = `I counted a second time: set to ${stockWithWord(940, options)}`;
  const savedAt = new Date(2026, 11, 28, 8, 14).toISOString();
  const at = new Date(savedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const repeated = (stockNow: number) => ({
    data: { mode: "SET", stockAfter: 940, stockNow, savedAt, replayed: true },
  });
  const said = (stockNow: number, rest: string) =>
    waitFor(() =>
      expect(screen.getByRole("alert").textContent).toBe(
        `Your count of ${stockWithWord(940, options)} was saved at ${at}, so this press changed nothing. When you pressed again, stock was ${stockWithWord(stockNow, options)}, ${rest}. If that fits, close this window.`,
      ),
    );
  const SOLD = "4 less, for example because goods were sold since";
  /** Set count 940, its answer lost. */
  const lostSet = async () => {
    mockPost.mockRejectedValueOnce(lost);
    const view = openWindow("Set count");
    type("940");
    await press(1);
    return view;
  };
  const again = () => screen.queryByRole("button", { name: AGAIN });
  const waitReady = () => waitFor(() => expect(again()).toBeEnabled(), { timeout: 3000 });
  const keys = () => mockPost.mock.calls.map((_, n) => keyOf(n));

  it("S-1: Save three more times: one marked key, the count, the stock now, and the window stays", async () => {
    const { onClose } = await lostSet();
    mockPost.mockResolvedValue(repeated(936));
    for (const sent of [2, 3, 4]) {
      await press(sent);
      await said(936, SOLD);
    }
    expect(keyOf(0)).toMatch(/^set:.{36}$/);
    expect(new Set(keys()).size).toBe(1);
    expect(screen.queryByTestId("count-preview")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("S-2: the button is dead for its first second, then sends the same count with its own key", async () => {
    const { onClose } = await lostSet();
    mockPost.mockResolvedValueOnce(repeated(936));
    await press(2);
    await said(936, SOLD);
    fireEvent.pointerDown(document.body); // the second half of a double click, outside
    expect(onClose).not.toHaveBeenCalled();
    const button = again() as HTMLElement;
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("type", "button");
    expect(button).not.toHaveFocus();
    fireEvent.click(button);
    expect(mockPost).toHaveBeenCalledTimes(2);
    await waitReady();
    mockPost.mockResolvedValueOnce({ data: { mode: "SET", stockAfter: 940 } });
    await act(async () => {
      fireEvent.click(again() as HTMLElement);
    });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(mockPost).toHaveBeenCalledTimes(3);
    expect(mockPost.mock.calls[2][1]).toEqual(mockPost.mock.calls[0][1]);
    expect(keyOf(2)).toMatch(/^set:.{36}$/);
    expect(keyOf(2)).not.toBe(keyOf(0));
  });

  it("S-3: the button's own answer lost: gone while it runs, and Save sends that key again", async () => {
    await lostSet();
    mockPost.mockResolvedValueOnce(repeated(936));
    await press(2);
    await waitReady();
    let fail: (e: unknown) => void = () => undefined;
    mockPost.mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));
    await act(async () => void fireEvent.click(again() as HTMLElement));
    await waitFor(() => expect(again()).toBeNull());
    await act(async () => fail(lost));
    expect(await screen.findByRole("alert")).toHaveTextContent(UNSAVED_COUNT);
    mockPost.mockResolvedValueOnce(repeated(936));
    await press(4);
    await said(936, SOLD);
    expect(keyOf(3)).toBe(keyOf(2));
    expect(keyOf(2)).not.toBe(keyOf(1));
  });

  it("S-4: stock still 940: the window closes with today's message", async () => {
    const { onClose } = await lostSet();
    mockPost.mockResolvedValueOnce(repeated(940));
    await press(2);
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(screen.getByText(`Stock updated to ${stockWithWord(940, options)}`)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /second time/ })).toBeNull();
  });

  it("S-4: a colleague counted 1,000: 60 more, no word about sales, with the button", async () => {
    await lostSet();
    mockPost.mockResolvedValueOnce(repeated(1000));
    await press(2);
    await said(1000, "60 more");
    expect(again()).toBeInTheDocument();
  });

  it("S-5: another number after the message: no button, it is sent with a new key and the window closes", async () => {
    const { onClose } = await lostSet();
    mockPost.mockResolvedValueOnce(repeated(936));
    await press(2);
    type("930");
    expect(again()).toBeNull();
    expect(screen.getByTestId("count-preview")).toHaveTextContent("930");
    await press(3);
    expect(mockPost.mock.calls[2][1]).toMatchObject({ parts: [{ unit: null, quantity: 930 }] });
    expect(keyOf(2)).not.toBe(keyOf(0));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it.each<[string, CountTarget, string[], number, CountTarget, string]>([
    ["36, then 12 in a box", product, ["36"], 36, { ...product, unitsPerBox: 12 }, "432 Pieces"],
    [
      "3 boxes of 12, then 10 in a box",
      { ...product, unitsPerBox: 12 },
      ["3"],
      36,
      { ...product, unitsPerBox: 10 },
      "30 Pieces",
    ],
    [
      "39 boxes of 24 and 4 pieces",
      { ...product, unitsPerBox: 24 },
      ["39", "4"],
      940,
      { ...product, unitsPerBox: 24 },
      "940 Pieces",
    ],
  ])(
    "S-7: %s: the button names the figure that its press would set",
    async (_name, before, typed, stockAfter, after, figure) => {
      const { onClose, rerender } = openWindow("Set count", undefined, before);
      typed.forEach((value, i) =>
        fireEvent.change(screen.getAllByRole("textbox")[i], { target: { value } }),
      );
      mockPost.mockRejectedValueOnce(lost);
      await press(1);
      rerender(<CountAdjustModal product={after} onClose={onClose} />);
      mockPost.mockResolvedValueOnce({
        data: { mode: "SET", stockAfter, stockNow: stockAfter - 1, savedAt, replayed: true },
      });
      await press(2);
      expect(await screen.findByRole("alert")).toHaveTextContent(
        `Your count of ${stockAfter} Pieces was saved`,
      );
      expect(screen.getByRole("button", { name: /second time/ })).toHaveTextContent(
        new RegExp(`set to ${figure}$`),
      );
      expect(mockPost.mock.calls[1][1]).toEqual(mockPost.mock.calls[0][1]);
      expect(keyOf(1)).toBe(keyOf(0));
    },
  );

  it("S-6: closed and opened again, the same number has another key; Adjust's key has no mark", async () => {
    const { unmount } = await lostSet();
    unmount();
    openWindow("Set count");
    type("940");
    await press(2);
    expect(mockPost.mock.calls[1][1]).toEqual(mockPost.mock.calls[0][1]);
    expect(keyOf(1)).not.toBe(keyOf(0));
    cleanup();
    openWindow();
    await press(3);
    expect(keyOf(2)).not.toMatch(/^set:/);
  });
});
