import { keepScreenFillingWindow } from "./keep-screen-filling-window";

// jsdom lays nothing out, so the sizes are set by hand.
const tap = (width: number, content: number) => {
  document.body.innerHTML = `<div role="dialog"><div class="overflow-y-auto"></div></div>`;
  const set = (el: Element, key: string, value: number) =>
    Object.defineProperty(el, key, { configurable: true, value });
  set(document.querySelector("[role=dialog]")!, "offsetWidth", width);
  set(document.querySelector(".overflow-y-auto")!, "scrollHeight", content);
  set(document.querySelector(".overflow-y-auto")!, "clientHeight", 500);
  const event = new Event("interact-outside", { cancelable: true });
  keepScreenFillingWindow(event);
  return event.defaultPrevented;
};

describe("keepScreenFillingWindow (W-2971)", () => {
  it("keeps a full-width scrolling window open", () => {
    expect(tap(window.innerWidth, 900)).toBe(true);
  });

  it("closes as before when there is room beside it, or it fits", () => {
    expect(tap(512, 900)).toBe(false);
    expect(tap(window.innerWidth, 500)).toBe(false);
  });
});
