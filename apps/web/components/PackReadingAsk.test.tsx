import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { API_ERROR_CODES, type PackAsk } from "@routeflow/types";
import { codedToastCopy } from "@/lib/generic-toast-copy";
import { handleMutationError } from "@/lib/mutation-error-toast";
import { usePackReadingSave } from "./PackReadingAsk";

const get = jest.fn();
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { get: (url: string) => get(url) },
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
}: {
  mutation: { mutate: jest.Mock; mutateAsync: jest.Mock };
  onResult?: (r: unknown) => void;
  options?: Record<string, unknown>;
  useAsync?: boolean;
  held?: { stock: number; cost: number | null; name?: string };
}) {
  const save = usePackReadingSave(mutation as any);
  const vars = { id: "p1", name: "Acme", unitsPerBox: 24 };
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

/** 100 pieces in at 10.00, 8 boxes of 24 out, by the server's own figures. */
const PROVEN: PackAsk = {
  stock: 92,
  boxPrice: 55,
  rows: [
    { side: "received", qty: 100, each: 10, suggested: "piece" },
    { side: "sold", qty: 8, each: 55, suggested: "box" },
  ],
  outcomes: [
    { received: "piece", sold: "box", stock: 60, average: 10 },
    { received: "piece", sold: "piece", stock: 92, average: 10 },
    { received: "box", sold: "box", stock: 460, average: 2 },
    { received: "box", sold: "piece", stock: 492, average: 2 },
  ],
};
const asking = (ask: PackAsk) => ({
  response: { status: 409, data: { code: API_ERROR_CODES.PACK_READING_REQUIRED, ask } },
});
const saveButton = () => screen.getByTestId("pack-reading-save");

describe("W-2213: one dialog, a line per source", () => {
  const vars = { id: "p1", name: "Acme", unitsPerBox: 24 };
  const open = async (
    error: unknown,
    held?: { stock: number; cost: number | null; name?: string },
  ) => {
    const user = userEvent.setup();
    const mutation = {
      mutate: jest.fn((_vars, opts) => opts.onError(error)),
      mutateAsync: jest.fn(),
    };
    renderWithProviders(<Harness mutation={mutation} held={held} />);
    await user.click(screen.getByRole("button", { name: "Save" }));
    mutation.mutate.mockImplementation(() => undefined);
    await screen.findByRole("dialog");
    return { user, mutation };
  };

  it("PI-W14: proven answers are filled in and the sentence says what they give", async () => {
    const { user, mutation } = await open(asking(PROVEN));
    expect(screen.getByTestId("pack-reading-received-piece")).toBeChecked();
    expect(screen.getByTestId("pack-reading-sold-box")).toBeChecked();
    expect(screen.getByText("100 came in at $10.00 each")).toBeInTheDocument();
    // PI-W19
    expect(
      screen.getByText("Stock: 92 now, 60 pieces after. Cost is $10.00 a piece, $240.00 a box."),
    ).toBeInTheDocument();
    await user.click(saveButton());
    await waitFor(() => expect(mutation.mutate).toHaveBeenCalledTimes(2));
    expect(mutation.mutate.mock.calls[1][0]).toEqual({
      ...vars,
      receivedReading: "piece",
      packReading: "box",
    });
  });

  it("PI-W15: changing a line changes the result, from the server's outcomes", async () => {
    const { user } = await open(asking(PROVEN));
    await user.click(screen.getByTestId("pack-reading-sold-piece"));
    expect(screen.getByText(/Stock: 92 now, 92 pieces after\./)).toBeInTheDocument();
    await user.click(screen.getByTestId("pack-reading-received-box"));
    expect(screen.getByText(/Stock: 92 now, 492 pieces after\./)).toBeVisible();
  });

  it("PI-W16: nothing proven: nothing is chosen, and Save waits for every answer", async () => {
    const rows = PROVEN.rows.map((r) => ({ ...r, suggested: null }));
    const { user } = await open(asking({ ...PROVEN, rows }));
    for (const radio of screen.getAllByRole("radio")) expect(radio).not.toBeChecked();
    expect(saveButton()).toBeDisabled();
    await user.click(screen.getByTestId("pack-reading-received-piece"));
    expect(saveButton()).toBeDisabled();
    await user.click(screen.getByTestId("pack-reading-sold-box"));
    expect(saveButton()).toBeEnabled();
  });

  it("PI-W20: a result below zero says so, and Save stays on", async () => {
    const [first, ...rest] = PROVEN.outcomes;
    await open(asking({ ...PROVEN, outcomes: [{ ...first, stock: -20 }, ...rest] }));
    expect(
      screen.getByText(/-20 pieces after\. That is below zero: check your answers\./),
    ).toBeVisible();
    expect(saveButton()).toBeEnabled();
  });

  const WAITING = "Answer each line to see the new stock.";
  const FILLED = /Filled in from your prices: change what is wrong\./;

  it("PI-W21: the waiting sentence goes with the last answer", async () => {
    const rows = PROVEN.rows.map((r) => ({ ...r, suggested: null }));
    const { user } = await open(asking({ ...PROVEN, rows }));
    expect(screen.getByText(WAITING)).toBeInTheDocument();
    await user.click(screen.getByTestId("pack-reading-received-piece"));
    expect(screen.getByText(WAITING)).toBeInTheDocument();
    await user.click(screen.getByTestId("pack-reading-sold-box"));
    expect(screen.queryByText(WAITING)).not.toBeInTheDocument();
    expect(screen.queryByText(FILLED)).not.toBeInTheDocument(); // PI-W22: nothing was filled in
  });

  it("PI-W22, PI-W24: says what was filled in, and where to correct the stock later", async () => {
    await open(asking(PROVEN));
    expect(screen.getByText(FILLED)).toBeInTheDocument();
    expect(
      screen.getByText(
        "If the stock is wrong later, set it with Count / Adjust on the product's page.",
      ),
    ).toBeInTheDocument();
  });

  it("PI-W23: more came back than went out", async () => {
    const [received, sold] = PROVEN.rows;
    await open(asking({ ...PROVEN, rows: [received, { ...sold, qty: -3, each: undefined }] }));
    expect(screen.getByText("3 came back")).toBeInTheDocument();
  });

  it("PI-W17: a 409 without `ask` (an older API) asks today's question and sends only its fields", async () => {
    const { user, mutation } = await open(required, { stock: 40, cost: 37.5 });
    expect(screen.getByText("Your stock shows 40")).toBeInTheDocument();
    expect(screen.getByText("Your cost is $37.50")).toBeInTheDocument();
    await user.click(screen.getByTestId("pack-reading-all-piece"));
    expect(saveButton()).toBeDisabled();
    await user.click(screen.getByTestId("pack-reading-cost-box"));
    await user.click(saveButton());
    await waitFor(() => expect(mutation.mutate).toHaveBeenCalledTimes(2));
    expect(mutation.mutate.mock.calls[1][0]).toEqual({
      ...vars,
      packReading: "piece",
      costAnswer: "box",
    });
  });

  it("PI-W17: with no stock the one answer is about the cost, and no cost asks stock only", async () => {
    const { user, mutation } = await open(required, { stock: 0, cost: 37.5 });
    expect(screen.getByText("Your cost so far")).toBeInTheDocument();
    await user.click(screen.getByTestId("pack-reading-all-box"));
    await user.click(saveButton());
    await waitFor(() => expect(mutation.mutate).toHaveBeenCalledTimes(2));
    expect(mutation.mutate.mock.calls[1][0]).toEqual({ ...vars, packReading: "box" });
  });

  it("PI-W25: no `ask`: each answer shows its result, below zero too", async () => {
    const { user } = await open(required, { stock: 92, cost: 10 });
    await user.click(screen.getByTestId("pack-reading-all-box"));
    expect(screen.getByText(WAITING)).toBeInTheDocument();
    await user.click(screen.getByTestId("pack-reading-cost-piece"));
    expect(
      screen.getByText("Stock: 92 now, 2,208 pieces after. Cost is $10.00 a piece, $240.00 a box."),
    ).toBeInTheDocument();
    await user.click(screen.getByTestId("pack-reading-all-piece"));
    expect(screen.getByText(/Stock: 92 now, 92 pieces after\./)).toBeInTheDocument();
  });

  it("PI-W25: a result below zero says so", async () => {
    const { user } = await open(required, { stock: -4, cost: null });
    await user.click(screen.getByTestId("pack-reading-all-box"));
    expect(
      screen.getByText("Stock: -4 now, -96 pieces after. That is below zero: check your answers."),
    ).toBeInTheDocument();
  });

  it.each([
    ["mutate", false],
    ["mutateAsync", true],
  ])(
    "PI-W26: a second 409 opens the question again, on the stock of now, and the answer is sent (%s)",
    async (_, useAsync) => {
      const user = userEvent.setup();
      const onError = jest.fn();
      const answers = [asking(PROVEN), required];
      const sent: unknown[] = [];
      const mutation = {
        mutate: jest.fn((v, opts) => {
          sent.push(v);
          if (answers.length > 0) opts.onError(answers.shift());
        }),
        mutateAsync: jest.fn((v) => {
          sent.push(v);
          return answers.length > 0 ? Promise.reject(answers.shift()) : Promise.resolve({});
        }),
      };
      get.mockResolvedValue({ data: { name: "Acme", currentStock: "60", averageCost: null } });
      renderWithProviders(
        <Harness
          mutation={mutation}
          useAsync={useAsync}
          onResult={onError}
          options={{ onError }}
          held={{ stock: 92, cost: null }}
        />,
      );
      await user.click(screen.getByRole("button", { name: "Save" }));
      await user.click(await screen.findByTestId("pack-reading-save"));
      await user.click(await screen.findByTestId("pack-reading-all-piece"));
      expect(get).toHaveBeenCalledWith("/products/p1");
      expect(screen.getByText("Stock: 60 now, 60 pieces after.")).toBeInTheDocument();
      await user.click(saveButton());
      await waitFor(() => expect(sent).toHaveLength(3));
      expect(sent[2]).toEqual({ ...vars, packReading: "piece" });
      if (!useAsync) expect(onError).not.toHaveBeenCalled();
    },
  );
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
    expect(await screen.findByText("Your stock shows 240")).toBeInTheDocument();
    expect(onError).not.toHaveBeenCalled();

    mutation.mutate.mockImplementation((_vars, opts) => opts.onSuccess({}));
    await user.click(await screen.findByTestId("pack-reading-all-box"));
    await user.click(saveButton());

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
    await user.click(await screen.findByTestId("pack-reading-all-piece"));
    await user.click(saveButton());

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
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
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
        await user.click(await screen.findByRole("radio", { name: answer }));
        await user.click(saveButton());
      }
      return { mutation, onResult };
    };

    it("PI-W8: no question needed: says nothing was answered", async () => {
      const { onResult } = await run(async () => ({ ok: true }));
      await waitFor(() => expect(onResult).toHaveBeenCalledWith({ answered: null }));
    });

    it("PI-W9: the answer re-sends and is reported, so the list keeps no Undo for it", async () => {
      const { mutation, onResult } = await run(() => Promise.reject(required), "Boxes of 24");
      await waitFor(() => expect(onResult).toHaveBeenCalledWith({ answered: "box" }));
      expect((mutation.mutateAsync.mock.calls as unknown[][])[1][0]).toMatchObject({
        packReading: "box",
      });
    });

    it("PI-W9: the quick edit's re-send carries the cost answer too", async () => {
      const user = userEvent.setup();
      const onResult = jest.fn();
      const mutation = {
        mutate: jest.fn(),
        mutateAsync: jest.fn().mockRejectedValueOnce(required),
      };
      const held = { stock: 40, cost: 37.5, name: "Acme Widget" };
      renderWithProviders(<Harness mutation={mutation} onResult={onResult} useAsync held={held} />);
      await user.click(screen.getByRole("button", { name: "Save" }));
      mutation.mutateAsync.mockResolvedValue({});
      // PI-W18
      await screen.findByRole("dialog", { name: "Boxes or pieces? Acme Widget" });
      await user.click(screen.getByTestId("pack-reading-all-box"));
      await user.click(screen.getByTestId("pack-reading-cost-piece"));
      await user.click(saveButton());
      await waitFor(() => expect(onResult).toHaveBeenCalledWith({ answered: "box" }));
      expect(mutation.mutateAsync).toHaveBeenCalledTimes(2);
      expect(mutation.mutateAsync.mock.calls[1][0]).toEqual({
        id: "p1",
        name: "Acme",
        unitsPerBox: 24,
        packReading: "box",
        costAnswer: "piece",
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
