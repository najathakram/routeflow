import * as React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRouter } from "next/navigation";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { RecordKitProvider, useRecordLeaveGuard } from "./record-leave-guard";

/**
 * W-1502 track B (item 37): the record kit's leave guard. A record with unsaved edits asks "Discard your changes?"
 * before a link, a router push or a tab close takes the person away; a clean record never asks; Save leaves with no
 * question. Built on next-navigation-guard, mounted once in app/providers.tsx (pinned in record-kit.pins.test.ts).
 */

const routerPush = jest.fn();
const appRouter = {
  push: routerPush,
  replace: jest.fn(),
  refresh: jest.fn(),
  back: jest.fn(),
  forward: jest.fn(),
  prefetch: jest.fn(),
};

function NoteForm({ onSaved }: { onSaved?: () => void }) {
  const router = useRouter();
  const [note, setNote] = React.useState("first");
  const leave = useRecordLeaveGuard({ what: "invoice", ready: true, value: { note } });
  return (
    <div>
      <label>
        Note
        <input value={note} onChange={(e) => setNote(e.target.value)} />
      </label>
      {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- any <a> must be caught, not only next/link */}
      <a href="/customers">Customers</a>
      <button type="button" onClick={() => router.push("/orders")}>
        Go to orders
      </button>
      <button
        type="button"
        onClick={() => {
          onSaved?.();
          leave.leaveWithoutAsking(() => router.push("/invoices/inv-1"));
        }}
      >
        Save
      </button>
      <span data-testid="dirty">{String(leave.dirty)}</span>
      {leave.dialog}
    </div>
  );
}

function renderInKit(ui: React.ReactElement) {
  return render(
    <AppRouterContext.Provider value={appRouter as never}>
      <RecordKitProvider>{ui}</RecordKitProvider>
    </AppRouterContext.Provider>,
  );
}

beforeEach(() => jest.clearAllMocks());

describe("record kit leave guard", () => {
  it("a clean record asks nothing: a link and a router push go straight through", async () => {
    renderInKit(<NoteForm />);
    // The guard leaves the click alone; this bubble listener reads that, then stops jsdom's own navigation.
    let guardStopped: boolean | null = null;
    const stopNav = (e: Event) => {
      guardStopped = e.defaultPrevented;
      e.preventDefault();
    };
    document.addEventListener("click", stopNav);
    fireEvent.click(screen.getByRole("link", { name: "Customers" }));
    document.removeEventListener("click", stopNav);
    expect(guardStopped).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "Go to orders" }));
    expect(screen.queryByText("Discard your changes?")).toBeNull();
    await waitFor(() => expect(routerPush).toHaveBeenCalledWith("/orders"));
  });

  it("typed edits + a link click opens the question and does not leave", async () => {
    renderInKit(<NoteForm />);
    await userEvent.type(screen.getByLabelText("Note"), " more");
    expect(screen.getByTestId("dirty")).toHaveTextContent("true");

    const click = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    act(() => {
      screen.getByRole("link", { name: "Customers" }).dispatchEvent(click);
    });
    expect(click.defaultPrevented).toBe(true);
    expect(await screen.findByText("Discard your changes?")).toBeInTheDocument();
    expect(screen.getByText(/unsaved edits to this invoice/i)).toBeInTheDocument();
    expect(routerPush).not.toHaveBeenCalled();
  });

  it("Keep editing stays on the record with the typed value", async () => {
    renderInKit(<NoteForm />);
    await userEvent.type(screen.getByLabelText("Note"), " more");
    await userEvent.click(screen.getByRole("button", { name: "Go to orders" }));
    await userEvent.click(await screen.findByRole("button", { name: "Keep editing" }));

    await waitFor(() => expect(screen.queryByText("Discard your changes?")).toBeNull());
    expect(screen.getByLabelText("Note")).toHaveValue("first more");
    expect(routerPush).not.toHaveBeenCalled();
  });

  it("Discard leaves for where the person was going", async () => {
    renderInKit(<NoteForm />);
    await userEvent.type(screen.getByLabelText("Note"), " more");
    await userEvent.click(screen.getByRole("button", { name: "Go to orders" }));
    await userEvent.click(await screen.findByRole("button", { name: "Discard" }));
    await waitFor(() => expect(routerPush).toHaveBeenCalledWith("/orders"));
  });

  it("Discard on a link follows it through the router: no page load, no second browser prompt", async () => {
    renderInKit(<NoteForm />);
    await userEvent.type(screen.getByLabelText("Note"), " more");
    act(() => {
      screen
        .getByRole("link", { name: "Customers" })
        .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    await userEvent.click(await screen.findByRole("button", { name: "Discard" }));
    await waitFor(() => expect(routerPush).toHaveBeenCalledWith("/customers"));
    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(false);
  });

  it("a ctrl-click (new tab) on a link is never asked", async () => {
    renderInKit(<NoteForm />);
    await userEvent.type(screen.getByLabelText("Note"), " more");
    const click = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      button: 0,
      ctrlKey: true,
    });
    const stop = (e: Event) => e.preventDefault();
    document.addEventListener("click", stop);
    act(() => {
      screen.getByRole("link", { name: "Customers" }).dispatchEvent(click);
    });
    document.removeEventListener("click", stop);
    expect(screen.queryByText("Discard your changes?")).toBeNull();
  });

  it("a popstate into an entry with no state (a #fragment) never throws", async () => {
    const errors: unknown[] = [];
    const onError = (e: ErrorEvent) => {
      errors.push(e.error);
      e.preventDefault();
    };
    window.addEventListener("error", onError);
    try {
      renderInKit(<NoteForm />);
      await userEvent.type(screen.getByLabelText("Note"), " more");
      act(() => {
        window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
      });
      expect(errors).toEqual([]);
    } finally {
      window.removeEventListener("error", onError);
    }
  });

  it("Save leaves with no question, even though the record is dirty", async () => {
    const onSaved = jest.fn();
    renderInKit(<NoteForm onSaved={onSaved} />);
    await userEvent.type(screen.getByLabelText("Note"), " more");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(routerPush).toHaveBeenCalledWith("/invoices/inv-1"));
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Discard your changes?")).toBeNull();
  });

  it("typing back to the saved value makes the record clean again", async () => {
    renderInKit(<NoteForm />);
    const input = screen.getByLabelText("Note");
    await userEvent.type(input, "x");
    expect(screen.getByTestId("dirty")).toHaveTextContent("true");
    await userEvent.type(input, "{Backspace}");
    expect(screen.getByTestId("dirty")).toHaveTextContent("false");
  });

  it("B3: the browser's leave prompt fires only while dirty", async () => {
    renderInKit(<NoteForm />);
    const clean = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(clean);
    expect(clean.defaultPrevented).toBe(false);

    await userEvent.type(screen.getByLabelText("Note"), " more");
    const dirty = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(dirty);
    expect(dirty.defaultPrevented).toBe(true);
  });

  it("the baseline is taken when the record is ready, so loading data is never an edit", () => {
    function Loader({ value, ready }: { value: string; ready: boolean }) {
      const leave = useRecordLeaveGuard({ what: "invoice", ready, value });
      return <span data-testid="dirty">{String(leave.dirty)}</span>;
    }
    const { rerender } = renderInKit(<Loader value="" ready={false} />);
    expect(screen.getByTestId("dirty")).toHaveTextContent("false");
    rerender(
      <AppRouterContext.Provider value={appRouter as never}>
        <RecordKitProvider>
          <Loader value="seeded from the server" ready />
        </RecordKitProvider>
      </AppRouterContext.Provider>,
    );
    expect(screen.getByTestId("dirty")).toHaveTextContent("false");
  });

  it("outside the kit provider the hook asks nothing and never throws", async () => {
    render(<NoteForm />, {
      wrapper: ({ children }) => (
        <AppRouterContext.Provider value={appRouter as never}>{children}</AppRouterContext.Provider>
      ),
    });
    await userEvent.type(screen.getByLabelText("Note"), " more");
    expect(screen.getByTestId("dirty")).toHaveTextContent("true");
    expect(screen.queryByText("Discard your changes?")).toBeNull();
  });
});

describe("record kit leave guard: a custom warning", () => {
  function Locked() {
    const router = useRouter();
    const leave = useRecordLeaveGuard({
      what: "receipt",
      ready: true,
      value: { n: 1 },
      warning: { title: "Leave this page?", description: "The receipt may already be saved." },
    });
    return (
      <div>
        <button type="button" onClick={() => router.push("/orders")}>
          Go to orders
        </button>
        <span data-testid="dirty">{String(leave.dirty)}</span>
        {leave.dialog}
      </div>
    );
  }

  it("asks with the caller's own fixed copy instead of Discard your changes", async () => {
    // A warning means the record is held (a lost receipt): it asks even though nothing was typed.
    renderInKit(<Locked />);
    await userEvent.click(screen.getByRole("button", { name: "Go to orders" }));
    expect(await screen.findByText("Leave this page?")).toBeInTheDocument();
    expect(screen.getByText("The receipt may already be saved.")).toBeInTheDocument();
    expect(screen.queryByText("Discard your changes?")).toBeNull();
    expect(routerPush).not.toHaveBeenCalled();
  });
});
