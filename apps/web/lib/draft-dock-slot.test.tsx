import * as React from "react";
import { render, act, cleanup } from "@testing-library/react";
import { readdirSync, readFileSync } from "fs";
import { join, relative } from "path";
import { registerDraftDockSlot, useDraftDockSlot } from "./draft-dock-slot";

/** SA-1066 A-3: the store that carries the header's slot element to the draft dock, which sits elsewhere in the tree. */
function Reader({ onRender }: { onRender: (el: HTMLElement | null) => void }) {
  onRender(useDraftDockSlot());
  return null;
}

afterEach(() => {
  cleanup();
  act(() => registerDraftDockSlot(null));
});

describe("draft-dock-slot store", () => {
  it("reads null until a slot registers, then the element, then null again when it goes", () => {
    const seen: Array<HTMLElement | null> = [];
    render(<Reader onRender={(el) => seen.push(el)} />);
    expect(seen[seen.length - 1]).toBeNull();

    const el = document.createElement("div");
    act(() => registerDraftDockSlot(el));
    expect(seen[seen.length - 1]).toBe(el);

    act(() => registerDraftDockSlot(null));
    expect(seen[seen.length - 1]).toBeNull();
  });

  it("registering the element already held does not re-render a reader", () => {
    let renders = 0;
    render(<Reader onRender={() => renders++} />);
    const el = document.createElement("div");
    act(() => registerDraftDockSlot(el));
    const after = renders;
    act(() => registerDraftDockSlot(el));
    expect(renders).toBe(after);
  });

  it("an unmounted reader is unsubscribed: a later registration does not touch it", () => {
    let renders = 0;
    const { unmount } = render(<Reader onRender={() => renders++} />);
    unmount();
    const after = renders;
    act(() => registerDraftDockSlot(document.createElement("div")));
    expect(renders).toBe(after);
  });
});

/** W-1765: the store holds one element. A page with a slot of its own would take the button and leave none on closing. */
it("only the dashboard header mounts a slot", () => {
  const web = join(__dirname, "..");
  const sources = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const p = join(dir, e.name);
      if (e.isDirectory()) return e.name === "node_modules" ? [] : sources(p);
      return /\.tsx$/.test(e.name) && !/\.test\.tsx$/.test(e.name) ? [p] : [];
    });
  const mounts = ["app", "components"]
    .flatMap((d) => sources(join(web, d)))
    .filter((p) =>
      /<DraftDockSlot[\s/>]/.test(readFileSync(p, "utf8").replace(/`<DraftDockSlot \/>`/g, "")),
    )
    .map((p) => relative(web, p).replace(/\\/g, "/"));
  expect(mounts).toEqual(["app/(dashboard)/layout.tsx"]);
});
