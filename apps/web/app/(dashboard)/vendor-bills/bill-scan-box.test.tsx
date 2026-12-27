import * as bill from "@/test-utils/bill-scan";
import { installScanClock } from "@/test-utils/scan-clock";
import { act, fireEvent, screen } from "@/test-utils/render";
import ExpensesPage from "./page";

/** W-3266: the scan box on New supplier bill, by the lines shown and sent. The steps: test-utils/bill-scan. */

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/vendor-bills",
  useSearchParams: () => new URLSearchParams("tab=inventory"),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/components/ScanInvoiceModal", () => ({ ScanInvoiceModal: () => null }));
jest.mock("@/lib/api-client", () => {
  const api = () =>
    jest.requireActual<typeof import("@/test-utils/bill-scan")>("@/test-utils/bill-scan").billApi;
  type Api = ReturnType<typeof api>;
  const send = (...a: Parameters<Api["send"]>) => api().send(...a);
  return {
    apiClient: {
      get: (...a: Parameters<Api["get"]>) => api().get(...a),
      post: send,
      patch: send,
      put: send,
    },
  };
});

installScanClock();
beforeEach(() => bill.openBill(ExpensesPage, "new"));

describe("New bill: what is on the bill is what was scanned", () => {
  it.each([
    [
      "five of one in a burst",
      "box A, box A, box A, box A, box A, answer A A A A A",
      "A 5x5 at 41.25",
    ],
    [
      "three in a burst, answered last first",
      "box A, box B, box D, answer D, answer B, answer A",
      "A 1x5 at 41.25 + B 1 at 2.5 + D 1 at 12",
    ],
    ["two codes of one new product at the same moment", "box B, box B, answer B B", "B 2 at 2.5"],
    [
      "A, B, A, B slowly",
      "box A, answer A, box B, answer B, box A, answer A, box B, answer B",
      "A 2x5 at 41.25 + B 2 at 2.5",
    ],
    [
      "a case code and a piece code",
      "box A, answer A, box AP, answer AP",
      "A 1x5 at 41.25 + A 1 at 8.25",
    ],
    [
      "Add Item, then a scan fills the empty line",
      "box B, answer B, add, box A, answer A",
      "B 1 at 2.5 + A 1x5 at 41.25",
    ],
    [
      "a count typed after the scan stands",
      "box A, answer A, box A, qty 0 9, answer A",
      "A 9x5 at 41.25",
    ],
    [
      "a count typed before it goes up by one",
      "box A, answer A, qty 0 9, box A, answer A",
      "A 10x5 at 41.25",
    ],
    [
      "the answer comes between the 1 and the 2 of 12",
      "box A, answer A, box A, qty 0 1, answer A, keys 2",
      "A 12x5 at 41.25",
    ],
    [
      "a typed cost and case size stay",
      "box A, answer A, cost 0 30, box A, answer A",
      "A 2x5 at 30",
    ],
    [
      "a line removed during its scan comes back as its own",
      "box A, answer A, box B, answer B, qty 1 4, box B, remove 1, answer B",
      "A 1x5 at 41.25 + B 1 at 2.5",
    ],
    [
      "12 typed on the empty line, then a scan: 1, as before",
      "qty 0 12, box A, answer A",
      "A 1x5 at 41.25",
    ],
    [
      "a case size typed during the scan: two lines",
      "box A, answer A, box A, pack 0 6, answer A",
      "A 1x6 at 41.25 + A 1x5 at 41.25",
    ],
  ])("%s", async (_name, steps, lines) => {
    await bill.run(`${steps}, save`);
    expect(bill.sent()).toBe(lines);
    expect(bill.pressed()).toBe("sent");
  });
});

describe("New bill: a line looking up a code in its own field goes first", () => {
  it.each([
    [
      "B there, A in the box",
      "box A, answer A, own 0 B, box A, answer A, answer B",
      "B 1 at 2.5 + A 1x5 at 41.25",
    ],
    [
      "D there, 30 typed as cost, A in the box",
      "box A, answer A, own 0 D, box A, answer A, cost 0 30, answer D",
      "D 1 at 12 + A 1x5 at 41.25",
    ],
    [
      "an unknown code there: the scan counts on the line",
      "box A, answer A, own 0 Z, box A, answer A, answer Z",
      "A 2x5 at 41.25",
    ],
    [
      "N there, the line above removed: its answer never takes the next line",
      "box A, answer A, box B, answer B, box D, answer D, own 1 N, remove 0, answer N",
      "B 1 at 2.5 + D 1 at 12",
    ],
  ])("%s", async (_name, steps, lines) => {
    await bill.run(`${steps}, save`);
    expect(bill.sent()).toBe(lines);
  });
});

describe("New bill: Create while a scanned code is looked up", () => {
  it("is busy, sends nothing by itself, and the next press sends what is on the screen", async () => {
    await bill.run("box A, answer A, box D, save, answer D");
    expect(bill.timesSent()).toBe(0);
    expect(bill.shown()).toBe("A 1x5 at 41.25 + D 1 at 12");
    await bill.run("save");
    expect(bill.sent()).toBe("A 1x5 at 41.25 + D 1 at 12");
    expect(bill.pressed()).toBe("busy sent");
  });

  it.each([
    ["one more A", "box A", "N 1 at ? + A 1x5 at 41.25 + D 1 at 12"],
    ["two more A", "box A, box A", "N 1 at ? + A 2x5 at 41.25 + D 1 at 12"],
  ])(
    "a product with no cost in A's own field, %s, D: nothing is sent, all are shown",
    async (_name, more, lines) => {
      const answers = more.replaceAll("box", "answer");
      await bill.run(
        `box A, answer A, own 0 N, ${more}, ${answers}, box D, save, answer N, answer D, save`,
      );
      expect(bill.pressed()).toBe("busy refused");
      expect(bill.shown()).toBe(lines);
      expect(screen.getByText("Cost is required.")).toBeInTheDocument();
    },
  );

  it("only a line's own lookup never makes it busy", async () => {
    await bill.run("box A, answer A, own 0 B, save");
    expect(bill.pressed()).toBe("sent");
  });

  it.each(["Z", "E"])("a code that adds nothing (%s) frees it and is named", async (code) => {
    await bill.run(`box A, answer A, box ${code}, save, answer ${code}, save`);
    expect(bill.pressed()).toBe("busy sent");
    expect(bill.sent()).toBe("A 1x5 at 41.25");
  });

  it("a refused save keeps the lines, and scans go on", async () => {
    await bill.run("box A, answer A, fail, save, box A, answer A, save");
    expect(bill.sent()).toBe("A 2x5 at 41.25");
  });

  it("nothing screen-only is sent", async () => {
    await bill.run("box A, answer A, qty 0 3, box A, answer A, save");
    expect(bill.lastSent()?.items).toEqual([
      { description: "Acme Cola", qty: 4, unitCost: 41.25, productId: "A", packSize: 5 },
    ]);
  });
});

describe("New bill: refused here though master sent it, the wrong product on it (W-3266, limit h)", () => {
  it.each([
    [
      "0 typed, B in A's own field, A three times",
      "box A, answer A, qty 0 0, own 0 B, box A, box A, box A, answer A A A, answer B",
      "B 0 at 2.5 + A 3x5 at 41.25",
      "Quantity must be greater than 0.",
    ],
    [
      "no cost, B in its own field, it again",
      "box N, answer N, own 0 B, box N, answer N, answer B",
      "B 1 at 2.5 + N 1 at ?",
      "Cost is required.",
    ],
  ])("%s", async (_name, steps, lines, why) => {
    await bill.run(`${steps}, save`);
    expect(bill.pressed()).toBe("refused");
    expect(bill.shown()).toBe(lines);
    expect(screen.getByText(why)).toBeInTheDocument();
  });
});

describe("New bill: the box itself", () => {
  it("is empty at once, says what it looks up and what came last, and has the cursor back", async () => {
    await bill.run("box A, box D");
    expect(screen.getByRole("textbox", { name: "Scan item:" })).toHaveValue("");
    expect(screen.getByText("Looking up 2 codes…")).toBeInTheDocument();
    await bill.run("answer A D");
    expect(screen.getByText("Last scan: Acme Ice")).toBeInTheDocument();
    await act(() => new Promise<void>((r) => setTimeout(r, 60)));
    expect(bill.scanBox()).toHaveFocus();
  });

  it("codes that added nothing stay named until scanned again or cleared", async () => {
    await bill.run("box Z, box E, answer Z E");
    expect(screen.getByText("Not added: UNKNZZ1, FAILEE1")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear codes not added" }));
    expect(screen.queryByText(/Not added/)).toBeNull();
    expect(bill.scanBox()).toHaveFocus();
  });

  it("one of two scans of a code fails: it stays named until it is scanned again", async () => {
    await bill.run("box A, box A, lose A, answer A");
    expect(bill.shown()).toBe("A 1x5 at 41.25");
    expect(screen.getByText("Not added: CASEAA1")).toBeInTheDocument();
    await bill.run("box A, answer A");
    expect(bill.shown()).toBe("A 2x5 at 41.25");
    expect(screen.queryByText(/Not added/)).toBeNull();
  });

  it("near matches are offered, and the one picked is added", async () => {
    await bill.run("box M, answer M");
    expect(bill.shown()).toBe("empty 1 at ?");
    fireEvent.click(await screen.findByRole("button", { name: "Add" }));
    await screen.findByText("Last scan: Acme Ice");
    await bill.run("save");
    expect(bill.sent()).toBe("D 1 at 12");
    expect(screen.queryByText(/Not added/)).toBeNull();
  });

  it("a scan still looked up when the window closes adds nothing to the next bill", async () => {
    await bill.run("box A, cancel");
    fireEvent.click(screen.getAllByRole("button", { name: "New bill" })[0]);
    await screen.findByRole("dialog", { name: /New supplier/ });
    await bill.run("answer A");
    expect(bill.shown()).toBe("empty 1 at ?");
    expect(screen.queryByText(/Looking up/)).toBeNull();
  });

  it("the cursor is not taken from someone typing meanwhile", async () => {
    await bill.run("box A");
    const notes = screen.getByPlaceholderText(/Internal notes/);
    notes.focus();
    await bill.run("answer A");
    await act(() => new Promise<void>((r) => setTimeout(r, 60)));
    expect(notes).toHaveFocus();
  });

  it("a code without an answer for 12 seconds is named, Create is free, and a late answer adds nothing", async () => {
    await bill.run("box A, answer A");
    jest.useFakeTimers({ advanceTimers: true });
    try {
      await bill.run("box D");
      await act(async () => jest.advanceTimersByTime(12_000));
    } finally {
      jest.useRealTimers();
    }
    expect(screen.getByText("Not added: ICEDDD1")).toBeInTheDocument();
    await bill.run("answer D, save");
    expect(bill.sent()).toBe("A 1x5 at 41.25");
  });
});
