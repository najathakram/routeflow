import * as React from "react";
import userEvent from "@testing-library/user-event";
import { act, renderWithProviders, screen } from "@/test-utils/render";
import { queryClientWithGlobalErrorToast, refusal } from "@/test-utils/global-error-toast";
import { apiClient } from "@/lib/api-client";
import { SetCostModal } from "./SetCostModal";
import { BulkSetCostModal } from "./BulkSetCostModal";

// The real save hooks and the app's own error handler; only the server's answers are made up.
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { patch: jest.fn(), post: jest.fn(), get: jest.fn() },
}));
jest.mock("@/lib/api/product-units", () => ({
  useUnitsEnabled: () => false,
  useProductUnits: () => ({ data: [] }),
}));

const patch = apiClient.patch as jest.Mock;
const post = apiClient.post as jest.Mock;
const global = jest.fn();

/** The next request waits until the test gives the server's answer. */
function held(door: jest.Mock) {
  let give!: (data: object) => void;
  let refuse!: (e: Error) => void;
  door.mockImplementationOnce(
    () =>
      new Promise((res, rej) => {
        give = (data) => res({ data });
        refuse = rej;
      }),
  );
  return {
    answer: (data: object) => act(async () => give(data)),
    fail: (e: Error) => act(async () => refuse(e)),
  };
}

function Page({ children }: { children: (close: () => void) => React.ReactNode }) {
  const [open, setOpen] = React.useState(true);
  return (
    <>
      <button onClick={() => setOpen(true)}>Open again</button>
      {open && children(() => setOpen(false))}
    </>
  );
}
const show = (children: (close: () => void) => React.ReactNode) =>
  renderWithProviders(<Page>{children}</Page>, {
    queryClient: queryClientWithGlobalErrorToast(global),
  });

const close = {
  Escape: () => userEvent.keyboard("{Escape}"),
  Cancel: () => userEvent.click(screen.getByRole("button", { name: "Cancel" })),
  X: () => userEvent.click(screen.getByRole("button", { name: "Close" })),
};
const ways = Object.keys(close) as (keyof typeof close)[];
const words = () => document.body.textContent ?? "";

beforeEach(() => {
  patch.mockReset();
  post.mockReset();
  global.mockReset();
});

describe("W-3298 Set cost, closed before it is saved", () => {
  const item = {
    id: "p",
    name: "Acme Cola",
    unit: "Case",
    currentStock: 24,
    unitsPerBox: 12,
    averageCost: null,
  };
  const question = { code: "COST_UNIT_CHECK", message: "x", asTyped: 5, alt: 60, factor: 12 };
  const typeAndSave = async () => {
    await userEvent.type(screen.getByRole("spinbutton"), "5");
    await userEvent.click(screen.getByRole("button", { name: "Set cost" }));
  };
  const NOT_SAVED =
    "The cost of Acme Cola was not changed. Open Set cost again and choose per case or per piece.";

  it.each(ways)("%s while it is saving: the question that comes back is said", async (way) => {
    const save = held(patch);
    show((onClose) => <SetCostModal item={item} onClose={onClose} />);
    await typeAndSave();
    await close[way]();
    expect(screen.queryByRole("dialog")).toBeNull();
    await save.fail(refusal(409, question));
    expect(screen.getByText("Cost not saved")).toBeInTheDocument();
    expect(screen.getByText(NOT_SAVED)).toBeInTheDocument();
    expect(global).not.toHaveBeenCalled();
  });

  it.each(ways)("%s with the question open says it, once", async (way) => {
    const save = held(patch);
    show((onClose) => <SetCostModal item={item} onClose={onClose} />);
    await typeAndSave();
    await save.fail(refusal(409, question));
    expect(screen.queryByText("Cost not saved")).toBeNull();
    await close[way]();
    expect(screen.getAllByText(NOT_SAVED)).toHaveLength(1);
  });

  it("closed while it is saving, and it saves: a window opened since stays open", async () => {
    const save = held(patch);
    show((onClose) => <SetCostModal item={item} onClose={onClose} />);
    await typeAndSave();
    await close.Cancel();
    await userEvent.click(screen.getByRole("button", { name: "Open again" }));
    await save.answer({ sizeChanged: false });
    expect(screen.getByText("Cost basis set")).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("closed with nothing asked says nothing", async () => {
    show((onClose) => <SetCostModal item={item} onClose={onClose} />);
    await userEvent.type(screen.getByRole("spinbutton"), "5");
    await close.Cancel();
    expect(words()).not.toContain("not saved");
  });
});

describe("W-3298 bulk Set cost, closed before it is saved", () => {
  const list = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      id: `p${i}`,
      name: `Acme ${String.fromCharCode(65 + i)}`,
      unitsPerBox: 12,
    }));
  const asked = (id: string) => ({
    productId: id,
    code: "COST_UNIT_CHECK",
    asTyped: 5,
    alt: 60,
    factor: 12,
  });
  const result = (updated: number, rows: object[] = []) => ({
    updated,
    movementIds: [],
    rows,
    sizeChanged: [],
  });
  const typeAndSave = async (n: number) => {
    for (const box of screen.getAllByRole("spinbutton")) await userEvent.type(box, "5");
    await userEvent.click(screen.getByRole("button", { name: `Set ${n} Costs` }));
  };
  const showList = (n: number) =>
    show((onClose) => (
      <BulkSetCostModal products={list(n)} fullName={(_id, name) => name} onClose={onClose} />
    ));

  it.each(ways)("%s while it is saving: the products left out are named", async (way) => {
    const save = held(post);
    showList(3);
    await typeAndSave(3);
    await close[way]();
    await save.answer(result(1, [asked("p0"), asked("p2")]));
    expect(
      screen.getByText(
        "1 product updated. Not saved: Acme A and Acme C. Open Set Costs again and choose Box or Piece.",
      ),
    ).toBeInTheDocument();
  });

  it("a long list names three and counts the rest", async () => {
    const save = held(post);
    showList(15);
    await typeAndSave(15);
    await close.Cancel();
    await save.answer(
      result(
        0,
        list(15).map((p) => asked(p.id)),
      ),
    );
    expect(screen.getByText("Costs not saved")).toBeInTheDocument();
    expect(words()).toContain("Not saved: Acme A, Acme B, Acme C and 12 more.");
  }, 20_000);

  it.each(ways)(
    "one of two answered, then %s: the answer is saved, the other is named",
    async (way) => {
      const save = held(post);
      showList(2);
      await typeAndSave(2);
      await save.answer(result(0, [asked("p0"), asked("p1")]));
      const answer = held(post);
      await userEvent.click(
        screen.getAllByRole("button", { name: "$5.00 per box ($0.4167 per piece)" })[0],
      );
      expect(post.mock.calls[1][1].items).toEqual([
        { productId: "p0", unitCost: 5, per: "pack", expectedFactor: 12, unitConfirmed: true },
      ]);
      // focus is on the next question, and a screen reader hears which product it is about
      expect(
        screen.getByRole("group", {
          name: "Is this cost per box or per piece? Cost per box for Acme B",
        }),
      ).toHaveFocus();
      await close[way]();
      expect(words()).toContain("Not saved: Acme B. Open Set Costs again and choose Box or Piece.");
      await answer.answer(result(1));
      expect(words()).toContain("1 product updated.");
      expect(words()).not.toContain("Not saved: Acme A");
    },
  );

  it("two answers tapped one after the other are both sent; the window closes when both are in", async () => {
    const save = held(post);
    showList(2);
    await typeAndSave(2);
    await save.answer(result(0, [asked("p0"), asked("p1")]));
    const [first, second] = [held(post), held(post)];
    const tap = () =>
      userEvent.click(
        screen.getAllByRole("button", { name: "$5.00 per box ($0.4167 per piece)" })[0],
      );
    await tap();
    await tap();
    expect(post).toHaveBeenCalledTimes(3);
    await second.answer(result(1));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await first.answer(result(1));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(words()).not.toContain("Not saved");
  });

  it("an answer that doesn't save asks again", async () => {
    const save = held(post);
    showList(1);
    await userEvent.type(screen.getByRole("spinbutton"), "5");
    await userEvent.click(screen.getByRole("button", { name: "Set 1 Cost" }));
    await save.answer(result(0, [asked("p0")]));
    const answer = held(post);
    await userEvent.click(screen.getByRole("button", { name: /^\$5\.00 per box/ }));
    expect(screen.queryByRole("group")).toBeNull();
    await answer.fail(refusal(500, {}));
    expect(screen.getByRole("group")).toBeInTheDocument();
    await close.Cancel();
    expect(words()).toContain("Not saved: Acme A.");
  });
});
