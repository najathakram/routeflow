/**
 * W-1870 F01: the frame after the chooser pick focuses the form's first field, but never takes focus from
 * anything the person is already using. The frame is controlled here: requestAnimationFrame is captured and
 * flushed by hand.
 */
import { focusSkipTargetNextFrame } from "./use-focus-new-line";

let frames: FrameRequestCallback[] = [];
const flush = () => {
  const run = frames;
  frames = [];
  run.forEach((cb) => cb(0));
};

beforeEach(() => {
  frames = [];
  jest.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    frames.push(cb);
    return frames.length;
  });
  document.body.innerHTML = `
    <input data-skip-target aria-label="Customer search" />
    <input aria-label="PO" />
    <select aria-label="Terms"><option>Net 30</option></select>`;
});
afterEach(() => jest.restoreAllMocks());

const el = (label: string) => document.querySelector<HTMLElement>(`[aria-label="${label}"]`)!;

it("an input focused before the frame flushes keeps focus", () => {
  focusSkipTargetNextFrame();
  el("PO").focus();
  flush();
  expect(document.activeElement).toBe(el("PO"));
});

it("a select focused before the frame flushes keeps focus", () => {
  focusSkipTargetNextFrame();
  el("Terms").focus();
  flush();
  expect(document.activeElement).toBe(el("Terms"));
});

it("with focus on the body (the pressed chooser button unmounted) the frame focuses the customer search", () => {
  focusSkipTargetNextFrame();
  (document.activeElement as HTMLElement | null)?.blur();
  expect(document.activeElement).toBe(document.body);
  flush();
  expect(document.activeElement).toBe(el("Customer search"));
});
