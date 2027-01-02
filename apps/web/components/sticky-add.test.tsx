import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { useAddBoxRoom } from "./sticky-add";

/** W-4026: [what, window, box top/left/right, Save bar] -> opens down?, room for the results, lift of a message. */
function Box() {
  const ref = React.useRef<HTMLDivElement>(null);
  useAddBoxRoom(ref);
  return <div ref={ref} data-testid="box" />;
}
const root = document.documentElement.style;
const inset = () => root.getPropertyValue("--toast-bottom-inset");

it.each([
  ["computer, box stuck above the Save bar", [1440, 900], 777, 952, 53, false, "769px", "0px"],
  ["low window, scrolled to the end", [1440, 600], 100, 952, 53, true, "369px", "0px"],
  ["phone, box stuck", [390, 844], 693, 342, 81, false, "685px", "159px"],
  ["phone, scrolled to the end", [390, 844], 100, 342, 81, true, "585px", "0px"],
  ["phone, box resting half way", [390, 844], 480, 342, 81, false, "472px", "0px"],
  ["low window", [390, 420], 269, 342, 81, false, "261px", "159px"],
])("%s", (_what, [width, height], top, right, bar, down, room, lift) => {
  Object.assign(window, { innerWidth: width, innerHeight: height });
  root.setProperty("--rf-bottom-bar-h", `${bar}px`);
  jest
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockReturnValue({ top, bottom: top + 70, right } as DOMRect);
  const { unmount } = render(<Box />);
  const box = screen.getByTestId("box");
  fireEvent.scroll(document.body);
  expect(box.hasAttribute("data-down")).toBe(down);
  expect(box.style.getPropertyValue("--rf-add-room")).toBe(room);
  expect(inset()).toBe(lift);
  unmount();
  expect(inset()).toBe("");
});

it("a render that moves nothing leaves the page's style alone", () => {
  const { rerender } = render(<Box />);
  const set = jest.spyOn(root, "setProperty");
  const remove = jest.spyOn(root, "removeProperty");
  rerender(<Box />);
  expect(set).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
});
