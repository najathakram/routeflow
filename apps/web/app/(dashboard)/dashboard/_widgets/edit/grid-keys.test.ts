import { indexKeyboardCoordinates, isIntermediate } from "./grid-keys";

/** A grid of cards of mixed sizes: a full-width card, two halves, a tall half, a short half, a full-width card. */
const RECTS: Record<string, { left: number; top: number; width: number; height: number }> = {
  a: { left: 0, top: 0, width: 1000, height: 100 },
  b: { left: 0, top: 120, width: 480, height: 200 },
  c: { left: 520, top: 120, width: 480, height: 200 },
  d: { left: 0, top: 340, width: 480, height: 455 },
  e: { left: 520, top: 340, width: 480, height: 90 },
  f: { left: 0, top: 815, width: 1000, height: 100 },
};
const IDS = Object.keys(RECTS);

const press = (code: string, from: string) => {
  const r = RECTS[from];
  const preventDefault = jest.fn();
  const out = indexKeyboardCoordinates(IDS)(
    { code, preventDefault } as unknown as KeyboardEvent,
    {
      context: {
        active: { id: from },
        over: { id: from },
        collisionRect: { ...r, right: r.left + r.width, bottom: r.top + r.height },
        droppableRects: new Map(Object.entries(RECTS)),
      },
    } as never,
  );
  return { out: out || undefined, preventDefault };
};
/** The id whose centre the returned top-left puts the held card's centre on. */
const target = (from: string, out: { x: number; y: number } | undefined) => {
  if (!out) return undefined;
  const r = RECTS[from];
  const cx = out.x + r.width / 2;
  const cy = out.y + r.height / 2;
  return IDS.find((id) => {
    const t = RECTS[id];
    return Math.abs(t.left + t.width / 2 - cx) < 1 && Math.abs(t.top + t.height / 2 - cy) < 1;
  });
};

describe("grid keyboard: every arrow moves one slot, whatever the card sizes", () => {
  const forward = ["ArrowDown", "ArrowRight"];
  const back = ["ArrowUp", "ArrowLeft"];
  it.each(forward)(
    "%s at the first and a middle item goes to the next item; at the last it stays",
    (code) => {
      expect(target("a", press(code, "a").out)).toBe("b");
      expect(target("d", press(code, "d").out)).toBe("e"); // a tall card onto a short one
      expect(press(code, "f").out).toBeUndefined();
    },
  );
  it.each(back)(
    "%s at the last and a middle item goes to the previous item; at the first it stays",
    (code) => {
      expect(target("f", press(code, "f").out)).toBe("e");
      expect(target("e", press(code, "e").out)).toBe("d");
      expect(press(code, "a").out).toBeUndefined();
    },
  );
  it("other keys are left alone", () => {
    const { out, preventDefault } = press("KeyA", "b");
    expect(out).toBeUndefined();
    expect(preventDefault).not.toHaveBeenCalled();
  });
  it("an arrow key is taken (the page does not scroll)", () => {
    expect(press("ArrowDown", "b").preventDefault).toHaveBeenCalled();
  });
});

describe("keyboard intent hooks", () => {
  const run = (code: string, from: string) => {
    const hooks = { target: jest.fn(), edge: jest.fn() };
    const r = RECTS[from];
    indexKeyboardCoordinates(IDS, hooks)(
      { code, preventDefault: jest.fn() } as unknown as KeyboardEvent,
      {
        context: {
          active: { id: from },
          over: { id: from },
          collisionRect: { ...r, right: r.left + r.width, bottom: r.top + r.height },
          droppableRects: new Map(Object.entries(RECTS)),
        },
      } as never,
    );
    return hooks;
  };
  it("reports the slot the key is heading for", () => {
    expect(run("ArrowUp", "d").target).toHaveBeenCalledWith("c");
    expect(run("ArrowDown", "d").target).toHaveBeenCalledWith("e");
  });
  it("reports an edge instead of a target", () => {
    const first = run("ArrowUp", "a");
    expect(first.edge).toHaveBeenCalledWith("Already first");
    expect(first.target).not.toHaveBeenCalled();
    expect(run("ArrowDown", "f").edge).toHaveBeenCalledWith("Already last");
    expect(run("ArrowLeft", "a").edge).toHaveBeenCalledWith("Already first");
    expect(run("ArrowRight", "f").edge).toHaveBeenCalledWith("Already last");
  });
  it("only the slot the key headed for is announced", () => {
    expect(isIntermediate("c", "d")).toBe(true);
    expect(isIntermediate("c", "c")).toBe(false);
    expect(isIntermediate(null, "d")).toBe(false);
  });
});
