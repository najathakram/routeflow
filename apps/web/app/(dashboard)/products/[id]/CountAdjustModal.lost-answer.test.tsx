import * as React from "react";
import type { QueryClient } from "@tanstack/react-query";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import { queryClientWithGlobalErrorToast } from "@/test-utils/global-error-toast";
import { countUnitOptions, stockWithWord } from "@/lib/product-count";
import { CountAdjustModal } from "./CountAdjustModal";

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
const ALREADY = /already saved/;
const options = countUnitOptions(product, null);
const SAVED_AT = "2026-12-28T09:40:00.000Z";
const CORRECTED_AT = "2026-12-28T09:42:00.000Z";
const clock = (iso: string) =>
  new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
const since = (shown: string) =>
  ` Corrections and counts since then: ${shown}, the last at ${clock(CORRECTED_AT)}.`;
const text = (after: number, now: number, at = "", corrected = "") =>
  `This adjustment of -10 was already saved${at}, so this press changed nothing. Stock after it: ${stockWithWord(after, options)}. Stock when you pressed again: ${stockWithWord(now, options)}.${corrected} If someone undid it by mistake or counted without it, or if this is a second one, make it again. Otherwise, close this window.`;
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
function openWindow(mode: "Adjust" | "Set count" = "Adjust", queryClient?: QueryClient) {
  const onClose = jest.fn();
  const view = renderWithProviders(<CountAdjustModal product={product} onClose={onClose} />, {
    queryClient,
  });
  fireEvent.click(screen.getByRole("radio", { name: mode }));
  type("10");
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
    "W-2: saved before, stock %i then and %i now: the window stays and says so, however often it is pressed; a new window has a new key",
    async (stockAfter, stockNow) => {
      mockPost.mockRejectedValueOnce(lost);
      mockPost.mockResolvedValue({
        data: { stockAfter, stockNow, deltaPieces: -10, replayed: true },
      });
      const { onClose, unmount } = openWindow();
      const said = () =>
        expect(screen.getByRole("alert").textContent).toBe(
          `${text(stockAfter, stockNow)}Remove again: 10 each`, // the alert holds the button too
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

  it("W-2: after the message a changed number is previewed from the stock now, sent under the window's key, and the window closes", async () => {
    mockPost.mockResolvedValueOnce({ data: { stockAfter: 90, stockNow: 95, replayed: true } });
    const { onClose } = openWindow();
    await press(1);
    expect(screen.queryByTestId("count-preview")).toBeNull();
    type("12");
    expect(screen.getByTestId("count-preview")).toHaveTextContent("83");
    await press(2);
    expect(mockPost.mock.calls[1][1]).toMatchObject({ parts: [{ unit: null, quantity: 12 }] });
    expect(keyOf(1)).toBe(keyOf(0));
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

  it("W-5: a lost Set count reads as before, and a first save never says already saved", async () => {
    mockPost.mockRejectedValueOnce(lost);
    const { onClose } = openWindow("Set count");
    await press(1);
    expect(await screen.findByRole("alert")).not.toHaveTextContent(UNSAVED);
    type("12");
    expect(screen.queryByRole("alert")).toBeNull();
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

describe("W-3412 one key per open window", () => {
  const twelve = (error: Error) => async () => {
    mockPost.mockRejectedValueOnce(error);
    type("12");
    await press(2);
    type("10");
  };
  it.each<[string, () => Promise<void>]>([
    [
      "a Set count in between",
      async () => {
        pick("Set count");
        type("100");
        await press(2);
        pick("Adjust");
        type("10");
      },
    ],
    [
      "an Add in between",
      async () => {
        pick("Add");
        await press(2);
        pick("Remove");
      },
    ],
    ["a refused 12 in between", twelve(refused)],
    ["a lost 12 in between", twelve(lost)],
  ])(
    "W-3412: an old entry keeps the window's key: a new one counted it twice after a lost answer (%s)",
    async (_name, between) => {
      mockPost.mockRejectedValue(lost);
      openWindow();
      await press(1);
      await between();
      await press(3);
      expect(mockPost.mock.calls[2][1]).toEqual(mockPost.mock.calls[0][1]);
      expect(keyOf(0)).toEqual(expect.any(String));
      expect(keyOf(2)).toBe(keyOf(0));
    },
  );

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
  it("the sentence is not shown on Set count, and is back on Adjust", async () => {
    mockPost.mockRejectedValueOnce(lost);
    openWindow();
    await press(1);
    pick("Set count");
    expect(screen.queryByText(UNSAVED)).toBeNull();
    pick("Adjust");
    expect(screen.getByRole("alert")).toHaveTextContent(UNSAVED);
  });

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

describe("W-3412 Count or adjust: again", () => {
  afterEach(() => jest.useRealTimers());

  const button = () => screen.queryByRole("button", { name: /again:/i });
  const replayed = (extra: object = {}) => ({
    data: { stockAfter: 90, stockNow: 100, deltaPieces: -10, replayed: true, ...extra },
  });
  async function openRepeat(extra: object = {}) {
    mockPost.mockResolvedValueOnce(replayed(extra));
    const view = openWindow();
    await press(1);
    await screen.findByRole("alert");
    return view;
  }

  it.each([
    [10, "+10", 100],
    [-10, "-10", 80],
    [0, "0", 90],
    [-12, "-12", 78],
  ])(
    "says when it was saved and what was corrected since (%i)",
    async (correctedSince, shown, stockNow) => {
      await openRepeat({ stockNow, savedAt: SAVED_AT, correctedSince, correctedAt: CORRECTED_AT });
      expect(screen.getByRole("alert").textContent).toBe(
        `${text(90, stockNow, ` at ${clock(SAVED_AT)}`, since(shown))}Remove again: 10 each`,
      );
    },
  );

  it("an Add says Add again", async () => {
    mockPost.mockResolvedValueOnce(replayed({ stockAfter: 110 }));
    openWindow();
    pick("Add");
    await press(1);
    expect(await screen.findByRole("button", { name: "Add again: 10 each" })).toBeInTheDocument();
  });

  it("is dead for its first second, is no submit button and doesn't take the focus", async () => {
    mockPost.mockResolvedValueOnce(replayed());
    openWindow();
    jest.useFakeTimers();
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: /^save$/i })));
    await act(async () => void (await jest.advanceTimersByTimeAsync(10)));
    const again = screen.getByRole("button", { name: "Remove again: 10 each" });
    expect(again).toBeDisabled();
    act(() => void jest.advanceTimersByTime(900));
    expect(again).toBeDisabled();
    act(() => void jest.advanceTimersByTime(100));
    expect(again).toBeEnabled();
    expect(again).toHaveAttribute("type", "button");
    expect(again).not.toHaveFocus();
  });

  it("sends the entry once under a new key, goes while that runs, and Save re-sends a lost one under that key", async () => {
    const { onClose } = await openRepeat();
    const again = screen.getByRole("button", { name: "Remove again: 10 each" });
    await waitFor(() => expect(again).toBeEnabled(), { timeout: 2000 });
    let fail: (e: unknown) => void = () => undefined;
    mockPost.mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));
    await act(async () => void fireEvent.click(again));
    await waitFor(() => expect(button()).toBeNull());
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(mockPost.mock.calls[1][1]).toEqual(mockPost.mock.calls[0][1]);
    expect(keyOf(1)).toEqual(expect.any(String));
    expect(keyOf(1)).not.toBe(keyOf(0));
    await act(async () => fail(lost));
    await press(3);
    expect(keyOf(2)).toBe(keyOf(1));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("text and button stand only while the form holds that entry", async () => {
    await openRepeat();
    type("12");
    expect(screen.queryByText(ALREADY)).toBeNull();
    expect(button()).toBeNull();
    type("10");
    expect(screen.getByText(ALREADY)).toBeInTheDocument();
    expect(button()).toHaveTextContent("Remove again: 10 each");
  });

  it("a second identical Set count shows no such text and no button", async () => {
    openWindow("Set count");
    await press(1);
    await press(2);
    expect(mockPost.mock.calls[1][1]).toEqual(mockPost.mock.calls[0][1]);
    expect(screen.queryByText(ALREADY)).toBeNull();
    expect(button()).toBeNull();
  });

  it("changed to 12 while Save runs: the text names the -10, with no button, until the next change; Save then posts 12 once", async () => {
    mockPost.mockRejectedValueOnce(lost);
    const { onClose } = openWindow();
    await press(1);
    let answer: (v: unknown) => void = () => undefined;
    mockPost.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: /^save$/i })));
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(2));
    type("12");
    await act(async () => answer(replayed()));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(text(90, 100)));
    expect(button()).toBeNull();
    type("13");
    expect(screen.queryByText(ALREADY)).toBeNull();
    type("12");
    expect(screen.queryByText(ALREADY)).toBeNull();
    type("10");
    expect(screen.getByText(ALREADY)).toBeInTheDocument();
    expect(button()).toHaveTextContent("Remove again: 10 each");
    type("12");
    expect(screen.queryByText(ALREADY)).toBeNull();
    await press(3);
    expect(mockPost.mock.calls[2][1]).toMatchObject({ parts: [{ unit: null, quantity: 12 }] });
    expect(keyOf(2)).toBe(keyOf(0));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(mockPost).toHaveBeenCalledTimes(3);
  });
});
