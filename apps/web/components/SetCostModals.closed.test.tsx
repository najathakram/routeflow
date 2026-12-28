import * as React from "react";
import userEvent from "@testing-library/user-event";
import { act, renderWithProviders, screen } from "@/test-utils/render";
import { aMomentLater } from "@/test-utils/a-moment-later";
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
    "The new cost of Acme Cola was not saved. Open Set cost again and choose per case or per piece.";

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
    aMomentLater();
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

  it("a lost reply is never called not saved, before or after the window closes", async () => {
    const save = held(patch);
    show((onClose) => <SetCostModal item={item} onClose={onClose} />);
    await typeAndSave();
    await save.fail(refusal(409, question));
    aMomentLater();
    const answer = held(patch);
    const box = screen.getByRole("button", { name: /^\$5\.00 per case/ });
    await userEvent.click(box);
    expect(box).toHaveAttribute("aria-pressed", "true"); // the question keeps its place while it saves
    await answer.fail(new Error("Network Error"));
    await close.Cancel();
    expect(
      screen.getByText(
        "We couldn't confirm that the cost of Acme Cola was saved. Check it before you set it again.",
      ),
    ).toBeInTheDocument();
    expect(words()).not.toContain("not saved");
    expect(global).not.toHaveBeenCalled();
  });

  it("answered and saved: the window closes and says only that", async () => {
    const save = held(patch);
    show((onClose) => <SetCostModal item={item} onClose={onClose} />);
    await typeAndSave();
    await save.fail(refusal(409, question));
    aMomentLater();
    const answer = held(patch);
    await userEvent.dblClick(screen.getByRole("button", { name: /^\$5\.00 per case/ }));
    expect(patch).toHaveBeenCalledTimes(2);
    await answer.answer({ sizeChanged: false });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(words()).toContain("Cost basis set");
    expect(words()).not.toContain("not saved");
  });

  it("a click aimed before the question came up does nothing: not the tick line, not Set", async () => {
    const save = held(patch);
    show((onClose) => <SetCostModal item={item} onClose={onClose} />);
    await typeAndSave();
    await save.fail(refusal(409, question));
    const line = screen.getByText(/Also rewrite open stock lots/);
    await userEvent.click(line);
    expect(screen.getByRole("checkbox")).not.toBeChecked();
    await userEvent.click(screen.getByRole("checkbox"));
    expect(screen.getByRole("checkbox")).not.toBeChecked();
    await userEvent.click(screen.getByRole("button", { name: "Set cost" }));
    expect(patch).toHaveBeenCalledTimes(1);
    aMomentLater();
    await userEvent.click(line);
    expect(screen.getByRole("checkbox")).toBeChecked();
  });

  it("a lost reply, then a new figure is asked about: closing speaks of the new cost only", async () => {
    const lost = held(patch);
    show((onClose) => <SetCostModal item={item} onClose={onClose} />);
    await typeAndSave();
    await lost.fail(new Error("Network Error"));
    const save = held(patch);
    await userEvent.type(screen.getByRole("spinbutton"), "0");
    await userEvent.click(screen.getByRole("button", { name: "Set cost" }));
    await save.fail(refusal(409, question));
    aMomentLater();
    await close.Cancel();
    expect(screen.getByText(NOT_SAVED)).toBeInTheDocument();
    expect(words()).not.toContain("was not changed");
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
    await userEvent.click(screen.getByRole("button", { name: `Set ${n} Cost${n > 1 ? "s" : ""}` }));
  };
  /** The page's own list: `drop` takes a product out of it, as the refetch after a save does. */
  let drop: (id: string) => void;
  function List({ n, onClose }: { n: number; onClose: () => void }) {
    const [gone, setGone] = React.useState<string[]>([]);
    drop = (id) => act(() => setGone((ids) => [...ids, id]));
    return (
      <BulkSetCostModal
        products={list(n).filter((p) => !gone.includes(p.id))}
        fullName={(_id, name) => name}
        onClose={onClose}
      />
    );
  }
  const showList = (n: number) => show((onClose) => <List n={n} onClose={onClose} />);
  const reading = (words: string, row: number) =>
    screen.getAllByRole("button", { name: new RegExp(`^\\$5\\.00 per ${words} `) })[row];
  const rows = () => screen.getAllByText(/^Acme [A-Z]$/).map((el) => el.textContent);
  /** n figures of 5, saved, and the server asks about `ids`. */
  let wait = true;
  const askAbout = async (n: number, ...ids: string[]) => {
    const save = held(post);
    showList(n);
    await typeAndSave(n);
    await save.answer(
      result(
        n - ids.length,
        ids.map((id) => asked(id)),
      ),
    );
    if (wait) aMomentLater();
  };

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

  it.each(ways)("one of two answered, then %s: both are named, nothing was sent", async (way) => {
    await askAbout(2, "p0", "p1");
    await userEvent.click(reading("box", 0));
    expect(post).toHaveBeenCalledTimes(1);
    // a screen reader hears which product a question is about
    expect(
      screen.getByRole("group", {
        name: "Is this cost per box or per piece? Cost per box for Acme B",
      }),
    ).toBeInTheDocument();
    await close[way]();
    expect(words()).toContain(
      "Not saved: Acme A and Acme B. Open Set Costs again and choose Box or Piece.",
    );
  });

  it("a choice can be changed; the last answer sends every last choice in one request", async () => {
    await askAbout(2, "p0", "p1");
    const save = held(post);
    await userEvent.click(reading("box", 0));
    expect(reading("box", 0)).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(reading("piece", 0));
    expect(reading("box", 0)).toHaveAttribute("aria-pressed", "false");
    await userEvent.click(reading("box", 1));
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[1][1].items).toEqual([
      { productId: "p0", unitCost: 5, per: "base", expectedFactor: 1, unitConfirmed: true },
      { productId: "p1", unitCost: 5, per: "pack", expectedFactor: 12, unitConfirmed: true },
    ]);
    await save.answer(result(2));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(words()).toContain("2 products updated.");
    expect(words()).not.toContain("Not saved: ");
  });

  it("a double click is one choice, and on the last question one request", async () => {
    await askAbout(2, "p0", "p1");
    held(post);
    await userEvent.dblClick(reading("piece", 0));
    expect(post).toHaveBeenCalledTimes(1);
    expect(reading("piece", 1)).toHaveAttribute("aria-pressed", "false");
    await userEvent.dblClick(reading("box", 1));
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("no row leaves or moves: saved, answered, or given a cost by someone else", async () => {
    await askAbout(3, "p0", "p2");
    drop("p1"); // saved, so the page's list no longer has it
    drop("p2"); // a colleague set it
    expect(rows()).toEqual(["Acme A", "Acme B", "Acme C"]);
    expect(screen.getByText("Saved as $0.4167 a piece")).toBeInTheDocument();
    await userEvent.click(reading("box", 0));
    expect(screen.getAllByRole("group")).toHaveLength(2);
    expect(rows()).toEqual(["Acme A", "Acme B", "Acme C"]);
    await close.Cancel();
    expect(words()).toContain("Not saved: Acme A and Acme C.");
  });

  it("figures and choices are locked while it saves, and Set sends nothing twice", async () => {
    await askAbout(2, "p0");
    const save = held(post);
    await userEvent.click(reading("box", 0));
    await userEvent.type(screen.getAllByRole("spinbutton")[1], "6");
    expect(screen.getAllByRole("spinbutton")[1]).toHaveValue(5);
    expect(reading("piece", 0)).toBeDisabled();
    await userEvent.keyboard("{Enter}");
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[1][1].items).toHaveLength(1); // the saved row isn't sent again
    await save.answer(result(1));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("a lost reply is never called not saved, before or after the window closes", async () => {
    await askAbout(2, "p0", "p1");
    const save = held(post);
    await userEvent.click(reading("box", 0));
    await userEvent.click(reading("box", 1));
    await save.fail(refusal(502, {}));
    await close.Cancel();
    expect(
      screen.getByText(
        "We couldn't confirm that these costs were saved: Acme A and Acme B. Check them before you set them again.",
      ),
    ).toBeInTheDocument();
    expect(words()).not.toContain("Not saved: ");
    expect(global).not.toHaveBeenCalled();
  });

  it("a saved row is never called not saved: its choice tapped again, or saved with no answer", async () => {
    await askAbout(3, "p0", "p1", "p2");
    await userEvent.click(reading("box", 0));
    const save = held(post);
    await userEvent.click(screen.getByRole("button", { name: "Set 3 Costs" }));
    // The first has its answer. The second isn't doubtful any more: a colleague entered a bill meanwhile.
    await save.answer(result(2, [asked("p2")]));
    aMomentLater();
    expect(screen.getByText("1 cost needs an answer above.")).toBeInTheDocument();
    await userEvent.click(reading("box", 0));
    await userEvent.click(reading("box", 1));
    await close.Cancel();
    expect(words()).toContain("Not saved: Acme C.");
  });

  it.each(["closed", "answered"])(
    "a saved row tapped to the other reading and back is as stored: %s",
    async (then) => {
      await askAbout(2, "p0", "p1");
      await userEvent.click(reading("box", 0));
      const save = held(post);
      await userEvent.click(screen.getByRole("button", { name: "Set 2 Costs" }));
      await save.answer(result(1, [asked("p1")]));
      aMomentLater();
      await userEvent.click(reading("piece", 0));
      expect(screen.getByRole("button", { name: "Set 2 Costs" })).toBeInTheDocument();
      await userEvent.click(reading("box", 0));
      expect(screen.getByText("Saved as $0.4167 a piece")).toBeInTheDocument();
      if (then === "closed") {
        await close.Cancel();
        expect(words()).toContain("Not saved: Acme B. Open");
      } else {
        held(post);
        await userEvent.click(reading("box", 1));
        expect(post.mock.calls[2][1].items).toEqual([
          { productId: "p1", unitCost: 5, per: "pack", expectedFactor: 12, unitConfirmed: true },
        ]);
      }
    },
  );

  it("a stored choice tapped again doesn't send another row's new figure", async () => {
    await askAbout(2, "p0", "p1");
    await userEvent.click(reading("box", 0));
    const save = held(post);
    await userEvent.click(screen.getByRole("button", { name: "Set 2 Costs" }));
    await save.answer(result(1, [asked("p1")]));
    aMomentLater();
    await userEvent.type(screen.getAllByRole("spinbutton")[1], "0"); // its question goes away
    await userEvent.click(reading("box", 0));
    expect(post).toHaveBeenCalledTimes(2);
    held(post);
    await userEvent.click(screen.getByRole("button", { name: "Set 1 Cost" }));
    expect(post.mock.calls[2][1].items).toMatchObject([{ productId: "p1", unitCost: 50 }]);
  });

  it("a changed choice whose reply was lost is sent again when it is tapped back", async () => {
    await askAbout(2, "p0", "p1");
    await userEvent.click(reading("box", 0));
    const first = held(post);
    await userEvent.click(screen.getByRole("button", { name: "Set 2 Costs" }));
    await first.answer(result(1, [asked("p1")]));
    aMomentLater();
    await userEvent.click(reading("piece", 0));
    const lost = held(post);
    await userEvent.click(reading("box", 1));
    await lost.fail(refusal(502, {}));
    held(post);
    await userEvent.click(reading("box", 0));
    expect(post.mock.calls[3][1].items[0]).toMatchObject({ productId: "p0", per: "pack" });
  });

  it("one product: a click aimed at Set before the question came up answers nothing", async () => {
    wait = false;
    await askAbout(1, "p0");
    wait = true;
    await userEvent.click(reading("box", 0));
    expect(reading("box", 0)).toHaveAttribute("aria-pressed", "false");
    expect(post).toHaveBeenCalledTimes(1);
    aMomentLater();
    held(post);
    await userEvent.click(reading("box", 0));
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("a refused save keeps the choices; Set sends them again", async () => {
    await askAbout(1, "p0");
    const save = held(post);
    await userEvent.click(reading("piece", 0));
    await save.fail(refusal(400, {}));
    expect(reading("piece", 0)).toHaveAttribute("aria-pressed", "true");
    held(post);
    await userEvent.click(screen.getByRole("button", { name: "Set 1 Cost" }));
    expect(post.mock.calls[2][1].items).toEqual([
      { productId: "p0", unitCost: 5, per: "base", expectedFactor: 1, unitConfirmed: true },
    ]);
  });
});
