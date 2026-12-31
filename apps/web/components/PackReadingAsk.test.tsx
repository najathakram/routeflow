import * as React from "react";
import userEvent from "@testing-library/user-event";
import { cleanup, fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { API_ERROR_CODES } from "@routeflow/types";
import { codedToastCopy } from "@/lib/generic-toast-copy";
import { handleMutationError } from "@/lib/mutation-error-toast";
import { CostDisplayContext } from "./cost/CostDisplay";
import { boxSizeCopy, packHeld, packReadingCopy, usePackReadingSave } from "./PackReadingAsk";

let mockDenied: string[] = [];
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => mockDenied,
  usePriceGridEditAllowed: () => !mockDenied.includes("PRICING"),
}));
const mockCount = jest.fn();
jest.mock("@/lib/api/inventory", () => ({
  ...jest.requireActual("@/lib/api/inventory"),
  useProductCount: () => ({ mutate: mockCount, isPending: false }),
}));

/** SA-961 R1: the save goes first; the server's 409 opens the question, and the answer re-sends the same save. */
const required = {
  response: { status: 409, data: { code: API_ERROR_CODES.PACK_READING_REQUIRED } },
};

function Harness({
  mutation,
  onResult,
  options,
  useAsync,
  held = { stock: 240, cost: null },
  unitsPerBox = 24,
}: {
  mutation: { mutate: jest.Mock; mutateAsync: jest.Mock };
  onResult?: (r: unknown) => void;
  options?: Record<string, unknown>;
  useAsync?: boolean;
  held?: Parameters<ReturnType<typeof usePackReadingSave>["mutate"]>[2];
  unitsPerBox?: number | null;
}) {
  const save = usePackReadingSave(mutation as any);
  const vars = { id: "p1", name: "Acme", unitsPerBox };
  return (
    <>
      <button
        onClick={() =>
          useAsync
            ? save.mutateAsync(vars, held).then(onResult, onResult)
            : save.mutate(vars, options ?? {}, held)
        }
      >
        Save
      </button>
      {save.dialog}
    </>
  );
}

describe("packReadingCopy", () => {
  it("PI-W1: asks about the stock number, and says what each answer does", () => {
    expect(packReadingCopy(240, 24)).toEqual({
      question: "Your stock shows 240. Is that 240 boxes or 240 pieces?",
      box: {
        label: "Boxes",
        preview:
          "Stock will be 5,760 pieces (240 × 24), and cost per piece is the cost divided by 24.",
      },
      piece: {
        label: "Pieces",
        preview: "Stock stays 240 pieces, and cost per piece stays as it is.",
      },
    });
  });

  it("PI-W2: one on hand reads as one", () => {
    const copy = packReadingCopy(1, 24);
    expect(copy.question).toBe("Your stock shows 1. Is that 1 box or 1 piece?");
    expect(copy.piece.preview).toBe("Stock stays 1 piece, and cost per piece stays as it is.");
  });

  it("PI-W3: a cost and no stock asks about the cost", () => {
    expect(packReadingCopy(0, 24)).toEqual({
      question: "Is this product's cost for a box of 24, or for one piece?",
      box: { label: "A box", preview: "Cost is divided by 24." },
      piece: { label: "One piece", preview: "Cost stays as it is." },
    });
  });
});

describe("W-2159: stock and cost both held", () => {
  const held = { stock: 40, cost: 37.5 };
  const harnessVars = { id: "p1", name: "Acme", unitsPerBox: 24 };
  const open = async (h: { stock: number; cost: number | null }) => {
    const user = userEvent.setup();
    const mutation = {
      mutate: jest.fn((_vars, opts) => opts.onError(required)),
      mutateAsync: jest.fn(),
    };
    renderWithProviders(<Harness mutation={mutation} held={h} />);
    await user.click(screen.getByRole("button", { name: "Save" }));
    return { user, mutation };
  };

  it("PI-W1: names the cost: both held asks stock then cost", () => {
    const copy = packReadingCopy(40, 5, 37.5) as any;
    expect(copy.question).toBe("1 of 2 · Your stock shows 40. Boxes or pieces?");
    expect(copy.cost.question).toBe(
      "2 of 2 · Your cost is $37.50. For a box of 5, or for one piece?",
    );
    expect(copy.cost.box.preview).toBe("Cost becomes $7.50 a piece, $37.50 a box.");
    expect(copy.cost.piece.preview).toBe("Cost stays $37.50 a piece, $187.50 a box.");
  });

  it("both answers go in one re-send", async () => {
    const { user, mutation } = await open(held);
    expect(await screen.findByText(/1 of 2 · Your stock shows 40/)).toBeInTheDocument();
    mutation.mutate.mockImplementation(() => undefined);
    await user.click(screen.getByRole("button", { name: "Pieces" }));
    expect(await screen.findByText(/2 of 2 · Your cost is \$37.50/)).toBeInTheDocument();
    expect(mutation.mutate).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByRole("button", { name: "A box" })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "A box" }));
    await waitFor(() => expect(mutation.mutate).toHaveBeenCalledTimes(2));
    expect(mutation.mutate.mock.calls[1][0]).toEqual({
      ...harnessVars,
      packReading: "piece",
      costAnswer: "box",
    });
  });

  it("a double-click on step 1 does not answer step 2", async () => {
    const { user, mutation } = await open(held);
    mutation.mutate.mockImplementation(() => undefined);
    await user.click(await screen.findByRole("button", { name: "Pieces" }));
    const box = await screen.findByRole("button", { name: "A box" });
    // The step 2 buttons are off for one frame, and a 2nd click of a multi-click is ignored even once on.
    await waitFor(() => expect(box).toBeEnabled());
    fireEvent.click(box, { detail: 2 });
    expect(mutation.mutate).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/2 of 2/)).toBeInTheDocument();
  });

  it("step 2 buttons are off for the frame right after step 1 is answered", async () => {
    const { mutation } = await open(held);
    mutation.mutate.mockImplementation(() => undefined);
    fireEvent.click(await screen.findByRole("button", { name: "Pieces" }));
    expect(screen.getByRole("button", { name: "A box" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "A box" }));
    expect(mutation.mutate).toHaveBeenCalledTimes(1);
  });

  it("step 2 heading receives focus", async () => {
    const { user } = await open(held);
    await user.click(await screen.findByRole("button", { name: "Pieces" }));
    const heading = await screen.findByText(/2 of 2/);
    await waitFor(() => expect(heading).toHaveFocus());
  });

  it("closing step 2 saves nothing", async () => {
    const { user, mutation } = await open(held);
    await user.click(await screen.findByRole("button", { name: "Pieces" }));
    await screen.findByText(/2 of 2/);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByText(/2 of 2/)).not.toBeInTheDocument());
    expect(mutation.mutate).toHaveBeenCalledTimes(1);
  });

  it("no cost access asks stock only", async () => {
    const { user, mutation } = await open({ stock: 40, cost: null });
    mutation.mutate.mockImplementation(() => undefined);
    await user.click(await screen.findByRole("button", { name: "Boxes" }));
    await waitFor(() => expect(mutation.mutate).toHaveBeenCalledTimes(2));
    expect(mutation.mutate.mock.calls[1][0]).toEqual({ ...harnessVars, packReading: "box" });
  });

  it("stock 0 names the cost and sends no costAnswer", async () => {
    const { user, mutation } = await open({ stock: 0, cost: 37.5 });
    mutation.mutate.mockImplementation(() => undefined);
    expect(
      await screen.findByText("Your cost is $37.50. For a box of 24, or for one piece?"),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "A box" }));
    await waitFor(() => expect(mutation.mutate).toHaveBeenCalledTimes(2));
    expect(mutation.mutate.mock.calls[1][0]).toEqual({ ...harnessVars, packReading: "box" });
  });

  it("mutateAsync carries both answers in one re-send (products list quick edit)", async () => {
    const user = userEvent.setup();
    const onResult = jest.fn();
    const mutation = { mutate: jest.fn(), mutateAsync: jest.fn().mockRejectedValueOnce(required) };
    renderWithProviders(<Harness mutation={mutation} onResult={onResult} useAsync held={held} />);
    await user.click(screen.getByRole("button", { name: "Save" }));
    mutation.mutateAsync.mockResolvedValue({});
    await user.click(await screen.findByRole("button", { name: "Boxes" }));
    const piece = await screen.findByRole("button", { name: "One piece" });
    await waitFor(() => expect(piece).toBeEnabled());
    await user.click(piece);
    await waitFor(() => expect(onResult).toHaveBeenCalledWith({ answered: "box" }));
    expect(mutation.mutateAsync).toHaveBeenCalledTimes(2);
    expect(mutation.mutateAsync.mock.calls[1][0]).toEqual({
      ...harnessVars,
      packReading: "box",
      costAnswer: "piece",
    });
  });
});

describe("W-3356: what the bills say", () => {
  const said = (bills: { cameIn: number; wentOut: number } | null) => ({
    response: { status: 409, data: { ...required.response.data, ...bills } },
  });
  const NUMBERS = { cameIn: 100, wentOut: 8 };
  const COUNTED = "If you bought 20 cases of 5, your bills already counted them as 100.";
  const SHELF =
    "If 100 single pieces came in and 8 boxes of 5 went out, the shelf holds 60. In that case save as Pieces, then count the shelf. If 100 boxes came in, not 20, save as Boxes.";

  /** The question on a pack of 5 with 92 at $10.00, through the page's save or the list's. */
  const open = async (bills: typeof NUMBERS | null, useAsync = false, cost: number | null = 10) => {
    const user = userEvent.setup();
    const mutation = {
      mutate: jest.fn((_vars, opts) => opts.onError(said(bills))),
      mutateAsync: jest.fn().mockRejectedValueOnce(said(bills)),
    };
    const held = { stock: 92, cost };
    renderWithProviders(
      <Harness mutation={mutation} useAsync={useAsync} held={held} unitsPerBox={5} />,
    );
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Pieces" });
    mutation.mutate.mockImplementation(() => undefined);
    mutation.mutateAsync.mockResolvedValue({});
    return { user, sent: useAsync ? mutation.mutateAsync : mutation.mutate };
  };
  const words = () => screen.getByRole("dialog").textContent ?? "";

  it.each([
    ["the product page", false],
    ["the products list", true],
  ])(
    "W1: both sentences on %s, and no cost for someone who may not see it",
    async (_, useAsync) => {
      await open(NUMBERS, useAsync, null);
      expect(screen.getByText(`${COUNTED} ${SHELF}`)).toBeInTheDocument();
      expect(
        screen.getByText("Stock stays 92 pieces, and cost per piece stays as it is."),
      ).toBeInTheDocument();
      expect(words()).not.toContain("$");
    },
  );

  it("W2 guard: the buttons, the steps and what they send are the same with and without the numbers", async () => {
    for (const bills of [NUMBERS, null]) {
      const { user, sent } = await open(bills);
      expect(
        screen.getByText("1 of 2 · Your stock shows 92. Boxes or pieces?"),
      ).toBeInTheDocument();
      expect(words()).toContain("Stock will be 460 pieces (92 × 5).");
      await user.click(screen.getByRole("button", { name: "Pieces" }));
      const piece = await screen.findByRole("button", { name: "One piece" });
      expect(words()).not.toContain("your bills");
      expect(words()).not.toContain("the shelf holds");
      await waitFor(() => expect(piece).toBeEnabled());
      await user.click(piece);
      await waitFor(() => expect(sent).toHaveBeenCalledTimes(2));
      expect(sent.mock.calls[1][0]).toEqual({
        id: "p1",
        name: "Acme",
        unitsPerBox: 5,
        packReading: "piece",
        costAnswer: "piece",
      });
      cleanup();
    }
  });

  it("W3 guard: without the numbers, today's words", async () => {
    await open(null);
    expect(words()).not.toContain("your bills");
    expect(words()).not.toContain("the shelf holds");
    expect(screen.getByText("Stock stays 92 pieces.")).toBeInTheDocument();
  });

  it.each([
    ["nothing went out", { cameIn: 100, wentOut: 0 }],
    ["boxes would leave less than zero", { cameIn: 100, wentOut: 21 }],
  ])("W4: no second sentence when %s", async (_, bills) => {
    await open(bills);
    expect(screen.getByText(COUNTED)).toBeInTheDocument();
    expect(words()).not.toContain("the shelf holds");
  });

  it("one case and one box read as one", async () => {
    await open({ cameIn: 5, wentOut: 1 });
    expect(
      screen.getByText(
        "If you bought 1 case of 5, your bills already counted it as 5. If 5 single pieces came in and 1 box of 5 went out, the shelf holds 0. In that case save as Pieces, then count the shelf. If 5 boxes came in, not 1, save as Boxes.",
      ),
    ).toBeInTheDocument();
  });
});

describe("usePackReadingSave", () => {
  it("PI-W4: the 409 asks, nothing shows as an error, and Boxes re-sends the same save with the answer", async () => {
    const user = userEvent.setup();
    const onError = jest.fn();
    const onSuccess = jest.fn();
    const mutation = {
      mutate: jest.fn((_vars, opts) => opts.onError(required)),
      mutateAsync: jest.fn(),
    };
    renderWithProviders(<Harness mutation={mutation} options={{ onError, onSuccess }} />);

    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(
      await screen.findByText("Your stock shows 240. Is that 240 boxes or 240 pieces?"),
    ).toBeInTheDocument();
    expect(screen.getByText(/Stock will be 5,760 pieces/)).toBeInTheDocument();
    expect(onError).not.toHaveBeenCalled();

    mutation.mutate.mockImplementation((_vars, opts) => opts.onSuccess({}));
    await user.click(screen.getByRole("button", { name: "Boxes" }));

    await waitFor(() => expect(mutation.mutate).toHaveBeenCalledTimes(2));
    expect(mutation.mutate.mock.calls[1][0]).toEqual({
      id: "p1",
      name: "Acme",
      unitsPerBox: 24,
      packReading: "box",
    });
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    expect(screen.queryByText(/Your stock shows/)).not.toBeInTheDocument();
  });

  it("PI-W5: Pieces sends the piece answer", async () => {
    const user = userEvent.setup();
    const mutation = {
      mutate: jest.fn((_vars, opts) => opts.onError(required)),
      mutateAsync: jest.fn(),
    };
    renderWithProviders(<Harness mutation={mutation} />);

    await user.click(screen.getByRole("button", { name: "Save" }));
    mutation.mutate.mockImplementation(() => undefined);
    await user.click(await screen.findByRole("button", { name: "Pieces" }));

    await waitFor(() => expect(mutation.mutate).toHaveBeenCalledTimes(2));
    expect(mutation.mutate.mock.calls[1][0].packReading).toBe("piece");
  });

  it("PI-W6: closing it saves nothing and reports no failure", async () => {
    const user = userEvent.setup();
    const onError = jest.fn();
    const mutation = {
      mutate: jest.fn((_vars, opts) => opts.onError(required)),
      mutateAsync: jest.fn(),
    };
    renderWithProviders(<Harness mutation={mutation} options={{ onError }} />);

    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText(/Your stock shows/);
    await user.keyboard("{Escape}");

    await waitFor(() => expect(screen.queryByText(/Your stock shows/)).not.toBeInTheDocument());
    expect(mutation.mutate).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it("PI-W7: any other failure goes to the page as before, with no question", async () => {
    const user = userEvent.setup();
    const onError = jest.fn();
    const other = { response: { status: 500, data: {} } };
    const mutation = {
      mutate: jest.fn((_vars, opts) => opts.onError(other, _vars, undefined)),
      mutateAsync: jest.fn(),
    };
    renderWithProviders(<Harness mutation={mutation} options={{ onError }} />);

    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(onError.mock.calls[0][0]).toBe(other);
    expect(screen.queryByRole("button", { name: "Boxes" })).not.toBeInTheDocument();
  });

  describe("mutateAsync", () => {
    const run = async (first: () => Promise<unknown>, answer?: string) => {
      const user = userEvent.setup();
      const onResult = jest.fn();
      const mutation = {
        mutate: jest.fn(),
        mutateAsync: jest.fn(first),
      };
      renderWithProviders(<Harness mutation={mutation} onResult={onResult} useAsync />);
      await user.click(screen.getByRole("button", { name: "Save" }));
      if (answer) {
        mutation.mutateAsync.mockImplementation(async () => ({ ok: true }));
        await user.click(await screen.findByRole("button", { name: answer }));
      }
      return { mutation, onResult };
    };

    it("PI-W8: no question needed: says nothing was answered", async () => {
      const { onResult } = await run(async () => ({ ok: true }));
      await waitFor(() => expect(onResult).toHaveBeenCalledWith({ answered: null }));
    });

    it("PI-W9: the answer re-sends and is reported, so the list keeps no Undo for it", async () => {
      const { mutation, onResult } = await run(() => Promise.reject(required), "Boxes");
      await waitFor(() => expect(onResult).toHaveBeenCalledWith({ answered: "box" }));
      expect((mutation.mutateAsync.mock.calls as unknown[][])[1][0]).toMatchObject({
        packReading: "box",
      });
    });

    it("PI-W10: closing it resolves null and sends nothing more", async () => {
      const user = userEvent.setup();
      const { mutation, onResult } = await run(() => Promise.reject(required));
      await screen.findByText(/Your stock shows/);
      await user.keyboard("{Escape}");
      await waitFor(() => expect(onResult).toHaveBeenCalledWith(null));
      expect(mutation.mutateAsync).toHaveBeenCalledTimes(1);
    });

    it("PI-W11: another failure still rejects", async () => {
      const other = { response: { status: 500, data: {} } };
      const { onResult } = await run(() => Promise.reject(other));
      await waitFor(() => expect(onResult).toHaveBeenCalledWith(other));
    });
  });
});

describe("the errors around it", () => {
  it("PI-W12: the global handler stays quiet on the question's 409", () => {
    const toast = jest.fn();
    handleMutationError(required, { meta: {} }, toast, { push: jest.fn() });
    expect(toast).not.toHaveBeenCalled();
  });

  it("PI-W13: a conversion too large for its column has its own sentence", () => {
    expect(
      codedToastCopy({
        response: { status: 409, data: { code: API_ERROR_CODES.PACK_CONVERSION_TOO_LARGE } },
      }),
    ).toBe("That many pieces won't fit. Choose Pieces, or use a smaller pack size.");
  });
});

describe("W-3740: one box size to another asks what the stock means", () => {
  const product = { id: "p1", name: "Acme Widget", unit: "Case", unitsPerBox: 5 as number | null };
  const heldOf = (from: number | null, stock: number, averageCost = 0) =>
    packHeld({ ...product, unitsPerBox: from, currentStock: stock, averageCost });
  const ASKS = /Is that still right\?/;
  const YES = "Yes, 100 pieces";
  const NO = "No, it's 20 boxes";
  const VARS = { id: "p1", name: "Acme", unitsPerBox: 10 };
  beforeEach(() => {
    mockDenied = [];
    mockCount.mockReset();
  });

  /** The product page's save, or the list's; `works` = the PATCH lands. */
  const press = async ({
    from = 5 as number | null,
    to = 10 as number | null,
    stock = 100,
    cost = 0,
    useAsync = false,
    works = true,
    costShown = true,
  } = {}) => {
    const user = userEvent.setup();
    const onResult = jest.fn();
    const options = { onSuccess: jest.fn(), onError: jest.fn() };
    const failed = { response: { status: 500, data: {} } };
    const mutation = {
      mutate: jest.fn((_v, o) => (works ? o.onSuccess({}) : o.onError(failed))),
      mutateAsync: jest.fn(() => (works ? Promise.resolve({}) : Promise.reject(failed))),
    };
    renderWithProviders(
      <CostDisplayContext.Provider
        value={{ shown: costShown, canToggle: true, toggle: () => undefined }}
      >
        <Harness
          mutation={mutation}
          onResult={onResult}
          options={options}
          useAsync={useAsync}
          held={heldOf(from, stock, cost)}
          unitsPerBox={to}
        />
      </CostDisplayContext.Provider>,
    );
    await user.click(screen.getByRole("button", { name: "Save" }));
    return { user, onResult, options, sent: useAsync ? mutation.mutateAsync : mutation.mutate };
  };
  const words = () => screen.getByRole("dialog").textContent ?? "";
  const countWindow = () => screen.queryByText("Count / Adjust \u2014 Acme Widget");

  it.each([
    ["5 to 10", 5, 10, 100, true],
    ["10 to 5", 10, 5, 100, true],
    ["5 to 7", 5, 7, 100, true],
    ["5 to 10 below zero", 5, 10, -100, true],
    ["5 to 5", 5, 5, 100, false],
    ["5 to blank", 5, null, 100, false],
    ["5 to 1", 5, 1, 100, false],
    ["blank to 5 (the server asks)", null, 5, 100, false],
    ["1 to 5 (the server asks)", 1, 5, 100, false],
    ["5 to 10, nothing in stock", 5, 10, 0, false],
    ["5 to 10, less than one box: both answers are 3 pieces", 5, 10, 3, false],
  ])("%s", async (_n, from, to, stock, asks) => {
    const { sent } = await press({ from, to, stock });
    expect(!!screen.queryByText(ASKS)).toBe(asks);
    expect(sent).toHaveBeenCalledTimes(asks ? 0 : 1);
  });

  it("a family holds no stock of its own and can't be counted: no question", async () => {
    const mutation = { mutate: jest.fn(), mutateAsync: jest.fn() };
    const held = packHeld({ ...product, kind: "FAMILY", currentStock: 100 });
    renderWithProviders(<Harness mutation={mutation} held={held} unitsPerBox={10} />);
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(mutation.mutate).toHaveBeenCalledTimes(1);
  });

  it.each([
    [100, 5, 10, YES, "10 boxes of 10.", NO, "20 boxes of 10 is 200 pieces."],
    [100, 10, 5, YES, "20 boxes of 5.", "No, it's 10 boxes", "10 boxes of 5 is 50 pieces."],
    [100, 5, 7, YES, "14 boxes of 7 and 2 pieces.", NO, "20 boxes of 7 is 140 pieces."],
    [
      103,
      5,
      10,
      "Yes, 103 pieces",
      "10 boxes of 10 and 3 pieces.",
      "No, it's 20 boxes and 3 pieces",
      "20 boxes of 10 and 3 pieces is 203 pieces.",
    ],
    [
      6,
      5,
      10,
      "Yes, 6 pieces",
      "6 pieces.",
      "No, it's 1 box and 1 piece",
      "1 box of 10 and 1 piece is 11 pieces.",
    ],
    [
      7.3,
      5,
      10,
      "Yes, 7.3 pieces",
      "7.3 pieces.",
      "No, it's 1 box and 2.3 pieces",
      "1 box of 10 and 2.3 pieces is 12.3 pieces.",
    ],
    [
      -100,
      5,
      10,
      "Yes, -100 pieces",
      "10 boxes of 10 below zero.",
      "No, it's 20 boxes below zero",
      "20 boxes of 10 is 200 pieces below zero.",
    ],
  ])("%d pieces, %d to %d: the real numbers", (stock, from, to, yes, yesSays, no, noSays) => {
    expect(boxSizeCopy(stock, from, to, true, null)).toEqual({
      question: `Your stock is ${yes.slice(5)}. Is that still right?`,
      piece: { label: yes, preview: yesSays },
      box: { label: no, preview: `${noSays} Save the size, then count the stock.` },
    });
  });

  describe.each([
    ["the product page", false],
    ["the products list", true],
  ])("%s", (_place, useAsync) => {
    it("Yes saves the size as today, once, and never sends a packReading", async () => {
      const { user, sent } = await press({ useAsync });
      await user.dblClick(screen.getByRole("button", { name: YES }));
      await waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
      expect((sent.mock.calls as unknown[][])[0][0]).toEqual(VARS);
      expect(countWindow()).toBeNull();
    });

    it("No saves the size, then opens the count in the new box; closing it says the stock stays", async () => {
      const { user, sent, onResult } = await press({ useAsync });
      await user.click(screen.getByRole("button", { name: NO }));
      await waitFor(() => expect(countWindow()).toBeInTheDocument());
      expect((sent.mock.calls as unknown[][])[0][0]).toEqual(VARS);
      expect(screen.getByLabelText(/^Case/)).toBeInTheDocument();
      expect(words()).toContain("\u00d710");
      if (useAsync) expect(onResult).toHaveBeenCalledWith({ answered: null });
      expect(mockCount).not.toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      expect(await screen.findByText("Not counted. Stock stays 100 pieces.")).toBeInTheDocument();
      expect(countWindow()).toBeNull();
    });

    it("a save that fails opens no count", async () => {
      const { user, sent } = await press({ useAsync, works: false });
      await user.click(screen.getByRole("button", { name: NO }));
      await waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
      expect(countWindow()).toBeNull();
    });

    it("closing the question saves nothing", async () => {
      const { user, sent, onResult } = await press({ useAsync });
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByText(ASKS)).toBeNull());
      expect(sent).not.toHaveBeenCalled();
      if (useAsync) expect(onResult).toHaveBeenCalledWith(null);
    });
  });

  it("once a count was sent, closing the window claims nothing about the stock", async () => {
    const { user } = await press();
    await user.click(screen.getByRole("button", { name: NO }));
    await user.type(await screen.findByLabelText(/^Case/), "20");
    await user.selectOptions(screen.getByLabelText(/Reason/), "COUNT_CORRECTION");
    await user.click(screen.getAllByRole("button", { name: "Save" }).at(-1)!);
    expect(mockCount).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText(/Not counted/)).toBeNull();
  });

  it("a person who may not count is told whom to ask; the size still saves and no count opens", async () => {
    mockDenied = ["CATALOG"];
    const { user, sent } = await press();
    expect(words()).toContain("Ask someone who may count stock to enter 200 pieces.");
    await user.click(screen.getByRole("button", { name: NO }));
    await waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
    expect(countWindow()).toBeNull();
  });

  const COST =
    "Cost stays $2.00 a piece, $20.00 a box. If it was for a box, change it in Set cost.";
  it.each([
    ["set and shown", 2, true, [], true],
    ["behind the eye", 2, false, [], false],
    ["not allowed", 2, true, ["PRICING"], false],
    ["none", 0, true, [], false],
  ])("cost %s", async (_n, cost, costShown, denied, says) => {
    mockDenied = denied;
    await press({ cost, costShown });
    expect(words().includes(COST)).toBe(says);
    expect(words().includes("$")).toBe(says);
  });
});
