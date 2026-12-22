import * as React from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ToastProvider } from "@routeflow/ui/web";
import {
  LIST_PREF_MAX_BYTES,
  LIST_VIEW_MAX,
  LIST_VIEW_MAX_VALUE,
  LIST_VIEW_NAME_MAX,
  listPrefFits,
  type ListView,
} from "@routeflow/types";
import { ViewsMenu } from "./ViewsMenu";
import { useListKit, useServerColumnStore, type ListKitColumn } from "./useListKit";

// W-1993 c2: the saved views menu, on the real kit and the real server store; only the
// preferences API is mocked.

const mutate = jest.fn();
let prefs: { data?: Record<string, string>; isPending: boolean } = { data: {}, isPending: false };
jest.mock("@/lib/api/users", () => ({
  usePreferences: () => prefs,
  useSavePreferences: () => ({ mutate }),
}));
const replace = jest.fn((url: string) => window.history.replaceState(null, "", url));
jest.mock("next/navigation", () => {
  const R = jest.requireActual<typeof import("react")>("react");
  return {
    usePathname: () => "/credit-notes",
    // Like Next: the same object until the query string changes, never a new one per render.
    useSearchParams: () => {
      const q = window.location.search;
      return R.useMemo(() => new URLSearchParams(q), [q]);
    },
    useRouter: () => ({ replace }),
  };
});

const COLUMNS: readonly ListKitColumn[] = [
  { id: "number", label: "Credit memo", hideable: false },
  { id: "customer", label: "Customer", hideable: true },
];
const PARAM_KEYS = ["status", "from", "to", "q"];
const KEY = "list.creditNotes";

const mk = (i: number, over: Partial<ListView> = {}): ListView => ({
  id: `v${i}`,
  name: `View ${i}`,
  hidden: [],
  sort: { key: "createdAt", dir: "desc" },
  search: "",
  params: {},
  ...over,
});
const seed = (views: ListView[], hidden: string[] = []) => {
  prefs = { data: { [KEY]: JSON.stringify({ v: 1, hidden, views }) }, isPending: false };
};

function Harness() {
  const store = useServerColumnStore("creditNotes");
  const kit = useListKit({
    columns: COLUMNS,
    store,
    defaultSort: { key: "createdAt", dir: "desc" },
    paramKeys: PARAM_KEYS,
  });
  return (
    <>
      <ViewsMenu {...kit} />
      <button onClick={() => kit.toggleColumn("customer")}>toggle customer</button>
      <output data-testid="state">
        {JSON.stringify({ hidden: kit.hidden, n: kit.views.length, err: kit.saveError })}
      </output>
    </>
  );
}
const mount = () =>
  render(
    <ToastProvider>
      <Harness />
    </ToastProvider>,
  );
const openMenu = () => fireEvent.click(screen.getByRole("button", { name: "Views" }));
const nameBox = () => screen.getByLabelText("View name") as HTMLInputElement;
const typeName = (v: string) => fireEvent.change(nameBox(), { target: { value: v } });
const saveBtn = () => fireEvent.click(screen.getByRole("button", { name: "Save view" }));
const panelViews = () =>
  within(screen.getByRole("dialog"))
    .getAllByRole("listitem")
    .map((li) => li.textContent);

// A stored value that fits with nothing hidden and has no room left for one more view: big views
// until the next would not fit, then smaller ones, the last cut down char by char to fill the gap.
function nearFullViews(): ListView[] {
  const shaped = (i: number, q: number, wide = false) =>
    mk(i, {
      params: wide
        ? { status: "x".repeat(200), from: "x".repeat(200), to: "x".repeat(200), q: "x".repeat(q) }
        : { q: "x".repeat(q) },
    });
  const fits = (views: ListView[]) => listPrefFits({ v: 1, hidden: [], views });
  const views: ListView[] = [];
  for (const wide of [true, false])
    while (fits([...views, shaped(views.length, 200, wide)]))
      views.push(shaped(views.length, 200, wide));
  for (let q = 199; q >= 0; q--) {
    if (fits([...views, shaped(views.length, q)])) {
      views.push(shaped(views.length, q));
      break;
    }
  }
  // Fill the last few bytes: grow the last view's q, then its name, while the value still fits.
  const last = views[views.length - 1]!;
  for (;;) {
    if (last.params.q!.length < LIST_VIEW_MAX_VALUE) {
      last.params.q += "x";
      if (fits(views)) continue;
      last.params.q = last.params.q.slice(0, -1);
    }
    if (last.name.length < LIST_VIEW_NAME_MAX) {
      last.name += "x";
      if (fits(views)) continue;
      last.name = last.name.slice(0, -1);
    }
    return views;
  }
}

afterEach(() => jest.useRealTimers());

beforeEach(() => {
  mutate.mockReset();
  replace.mockClear();
  prefs = { data: {}, isPending: false };
  window.history.replaceState(null, "", "/credit-notes");
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: query.includes("min-width"),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  });
});

describe("ViewsMenu list", () => {
  it("shows Default first with no delete button, then the saved views in stored order", () => {
    seed([mk(2), mk(1), mk(3)]);
    mount();
    openMenu();
    expect(panelViews()).toEqual(["Default", "View 2", "View 1", "View 3"]);
    expect(screen.queryByRole("button", { name: "Delete view Default" })).toBeNull();
    expect(screen.getByRole("button", { name: "Delete view View 1" })).toBeInTheDocument();
  });

  it("choosing a view applies it and closes the panel", () => {
    seed([mk(1, { hidden: ["customer"], params: { status: "ISSUED" } })]);
    mount();
    openMenu();
    fireEvent.click(screen.getByRole("button", { name: "View 1" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByTestId("state")).toHaveTextContent('"hidden":["customer"]');
    expect(window.location.search).toBe("?status=ISSUED");
  });

  it("Default clears the hidden columns and the filters, and closes", () => {
    seed([mk(1)], ["customer"]);
    window.history.replaceState(null, "", "/credit-notes?status=ISSUED&search=acme");
    mount();
    openMenu();
    fireEvent.click(screen.getByRole("button", { name: "Default" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByTestId("state")).toHaveTextContent('"hidden":[]');
    expect(window.location.search).toBe("");
  });

  it("is there at every width: the wrapper has no hidden class", () => {
    mount();
    expect(
      screen.getByRole("button", { name: "Views" }).closest("[data-list-kit-views]"),
    ).not.toHaveClass("hidden");
  });
});

describe("ViewsMenu save", () => {
  it.each([
    ["", "Type a name for the view."],
    ["   ", "Type a name for the view."],
    ["x".repeat(LIST_VIEW_NAME_MAX + 1), `Use ${LIST_VIEW_NAME_MAX} characters or fewer.`],
    ["default", '"Default" is the built-in view. Choose another name.'],
    ["VIEW 1", "A view with that name already exists."],
  ])("says why for %j and keeps the typed text", (typed, sentence) => {
    seed([mk(1)]);
    mount();
    openMenu();
    typeName(typed);
    saveBtn();
    expect(screen.getByRole("alert")).toHaveTextContent(sentence);
    expect(nameBox().value).toBe(typed);
    expect(screen.getByTestId("state")).toHaveTextContent('"n":1');
  });

  it("accepts exactly 40 characters, clears the box and says it was saved", () => {
    mount();
    openMenu();
    const forty = "x".repeat(LIST_VIEW_NAME_MAX);
    typeName(forty);
    saveBtn();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent(`View "${forty}" saved.`);
    expect(nameBox().value).toBe("");
    expect(screen.getByTestId("state")).toHaveTextContent('"n":1');
  });

  it("Enter in the box saves", () => {
    mount();
    openMenu();
    typeName("Mine");
    fireEvent.submit(nameBox().closest("form")!);
    expect(panelViews()).toContain("Mine");
  });

  it("accepts the 20th view and refuses the 21st with the count from the constant", () => {
    seed(Array.from({ length: LIST_VIEW_MAX - 1 }, (_, i) => mk(i)));
    mount();
    openMenu();
    typeName("Twentieth");
    saveBtn();
    expect(screen.queryByRole("alert")).toBeNull();
    typeName("Twenty first");
    saveBtn();
    expect(screen.getByRole("alert")).toHaveTextContent(
      `A list keeps up to ${LIST_VIEW_MAX} saved views, and fewer if they are very large. Delete one and try again.`,
    );
    expect(nameBox().value).toBe("Twenty first");
    expect(screen.getByTestId("state")).toHaveTextContent(`"n":${LIST_VIEW_MAX}`);
  });

  it("the byte cap says the same true sentence, inline only, with no toast", () => {
    const views = nearFullViews();
    expect(views.length).toBeLessThan(LIST_VIEW_MAX);
    expect(
      listPrefFits({ v: 1, hidden: [], views: [...views, mk(99, { name: "One more" })] }),
    ).toBe(false);
    expect(JSON.stringify({ v: 1, hidden: [], views }).length).toBeLessThanOrEqual(
      LIST_PREF_MAX_BYTES,
    );
    seed(views);
    mount();
    openMenu();
    typeName("One more");
    saveBtn();
    expect(screen.getByRole("alert")).toHaveTextContent("fewer if they are very large");
    expect(screen.queryByText(/didn't fit in what a list can remember/)).toBeNull();
    expect(mutate).not.toHaveBeenCalled();
  });

  it("a view survives a remount through the stored preferences", () => {
    jest.useFakeTimers();
    const first = mount();
    openMenu();
    typeName("Kept");
    saveBtn();
    act(() => {
      jest.advanceTimersByTime(400);
    });
    jest.useRealTimers();
    expect(mutate).toHaveBeenCalledTimes(1);
    prefs = {
      data: { [KEY]: (mutate.mock.calls[0][0] as Record<string, string>)[KEY] },
      isPending: false,
    };
    first.unmount();
    mount();
    openMenu();
    expect(panelViews()).toEqual(["Default", "Kept"]);
  });
});

describe("ViewsMenu delete and Undo", () => {
  const del = (n: number) =>
    fireEvent.click(screen.getByRole("button", { name: `Delete view View ${n}` }));

  it("deletes in one step, closes the panel, toasts, and Undo puts the view back at its place", () => {
    seed([mk(1), mk(2), mk(3)]);
    mount();
    openMenu();
    del(2);
    expect(screen.queryByRole("dialog")).toBeNull(); // the modal panel would hide the Undo toast
    expect(screen.getByTestId("state")).toHaveTextContent('"n":2');
    expect(screen.getByText('View "View 2" deleted')).toBeInTheDocument();
    fireEvent.click(screen.getByText("Undo"));
    openMenu();
    expect(panelViews()).toEqual(["Default", "View 1", "View 2", "View 3"]);
  });

  it("a second Undo is silent because the same view is already back", () => {
    seed([mk(1), mk(2)]);
    mount();
    openMenu();
    del(1);
    const undo = screen.getByText("Undo");
    // The toast leaves the DOM when it is pressed, but a press that lands during its exit animation
    // still reaches the handler: keep the one React holds for the button and call it twice.
    const key = Object.keys(undo).find((k) => k.startsWith("__reactProps$"))!;
    const props = (undo as unknown as Record<string, { onClick: (e: object) => void }>)[key]!;
    const press = () => act(() => props.onClick({ defaultPrevented: false }));
    press();
    expect(screen.getByTestId("state")).toHaveTextContent('"n":2'); // back, and the kit has rendered
    press();
    openMenu();
    expect(panelViews()).toEqual(["Default", "View 1", "View 2"]);
    expect(screen.queryByText(/can't come back/)).toBeNull();
    expect(screen.queryByText(/A list keeps up to/)).toBeNull();
  });

  it("Undo after another view took the name says why", () => {
    seed([mk(1), mk(2)]);
    mount();
    openMenu();
    del(1);
    openMenu();
    typeName("view 1");
    saveBtn();
    fireEvent.click(screen.getByText("Undo"));
    expect(
      screen.getByText(`"View 1" can't come back: another view now has that name.`),
    ).toBeInTheDocument();
    expect(panelViews()).toEqual(["Default", "View 2", "view 1"]);
  });

  it("Undo into a full list says so", () => {
    seed(Array.from({ length: LIST_VIEW_MAX }, (_, i) => mk(i)));
    mount();
    openMenu();
    del(0);
    openMenu();
    typeName("Taken slot");
    saveBtn();
    fireEvent.click(screen.getByText("Undo"));
    expect(
      screen.getByText(
        `"View 0" can't come back: a list keeps up to ${LIST_VIEW_MAX} saved views, and fewer if they are very large.`,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Delete one and try again/)).toBeNull();
    expect(screen.queryByText(/didn't fit in what a list can remember/)).toBeNull();
  });

  it("keeps the Undo toast up for 8 seconds", () => {
    jest.useFakeTimers();
    seed([mk(1)]);
    mount();
    openMenu();
    del(1);
    act(() => {
      jest.advanceTimersByTime(7000);
    });
    expect(screen.getByText('View "View 1" deleted')).toBeInTheDocument();
    act(() => {
      jest.advanceTimersByTime(1500);
    });
    expect(screen.queryByText('View "View 1" deleted')).toBeNull();
  });
});

describe("ViewsMenu refused writes", () => {
  it("a refused save shows one error toast with the panel closed, then clears it", () => {
    jest.useFakeTimers();
    mutate.mockImplementation((_v: unknown, opts: { onError: () => void }) => opts.onError());
    mount();
    fireEvent.click(screen.getByText("toggle customer"));
    act(() => {
      jest.advanceTimersByTime(400);
    });
    expect(
      screen.getAllByText("Your last change to columns and views wasn't saved. Try again."),
    ).toHaveLength(1);
    expect(screen.getByTestId("state")).toHaveTextContent('"err":null');
  });

  it("a column toggle that does not fit shows one toast", () => {
    const views = nearFullViews();
    expect(listPrefFits({ v: 1, hidden: ["customer"], views })).toBe(false);
    seed(views);
    mount();
    fireEvent.click(screen.getByText("toggle customer"));
    expect(screen.getAllByText(/didn't fit in what a list can remember/)).toHaveLength(1);
    expect(screen.getByTestId("state")).toHaveTextContent('"err":null');
    expect(mutate).not.toHaveBeenCalled();
  });
});

describe("ViewsMenu keyboard", () => {
  it("opens with Enter, Escape closes it, and focus returns to the Views button", async () => {
    const user = userEvent.setup();
    mount();
    await user.tab();
    const button = screen.getByRole("button", { name: "Views" });
    expect(button).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("dialog", { name: "Views" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(button).toHaveFocus());
  });

  it("choosing a view with Enter applies it, closes, and focus returns to the button", async () => {
    const user = userEvent.setup();
    seed([mk(1, { hidden: ["customer"] })]);
    mount();
    await user.click(screen.getByRole("button", { name: "Views" }));
    screen.getByRole("button", { name: "View 1" }).focus();
    await user.keyboard("{Enter}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByTestId("state")).toHaveTextContent('"hidden":["customer"]');
    await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toHaveFocus());
  });

  it("deleting with Enter closes the panel and focus is on the Views button, not the body", async () => {
    const user = userEvent.setup();
    seed([mk(1), mk(2)]);
    mount();
    await user.click(screen.getByRole("button", { name: "Views" }));
    screen.getByRole("button", { name: "Delete view View 1" }).focus();
    await user.keyboard("{Enter}");
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(screen.getByRole("button", { name: "Views" })).toHaveFocus());
    expect(document.activeElement).not.toBe(document.body);
  });
});
