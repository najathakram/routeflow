import * as React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { ToastProvider, useToast } from "@routeflow/ui/web";

/** W-4053: a message that goes up between a press and its release covers the button and takes the release. */
let api: ReturnType<typeof useToast>;
function Page() {
  api = useToast();
  return <button>Add</button>;
}
const raise = (title: string, variant?: "error") => act(() => void api.toast({ title, variant }));
const shown = () => screen.queryAllByText(/^(Removed|Failed|Saved)$/).map((t) => t.textContent);
const button = () => screen.getByRole("button", { name: "Add" });

beforeEach(() => {
  jest.useFakeTimers();
  render(
    <ToastProvider>
      <Page />
    </ToastProvider>,
  );
});
afterEach(() => jest.useRealTimers());

describe("a message never goes up under a press", () => {
  it("waits for the release, then shows every message in the order they came", () => {
    fireEvent.mouseDown(button());
    raise("Removed");
    raise("Failed", "error");
    expect(shown()).toEqual([]);
    fireEvent.mouseUp(button());
    expect(shown()).toEqual(["Removed", "Failed"]);
  });

  it("shows at once when nothing is pressed, by keyboard, and in the click itself", () => {
    raise("Saved");
    fireEvent.keyDown(button(), { key: "Enter" });
    raise("Removed");
    expect(shown()).toEqual(["Saved", "Removed"]);
    fireEvent.mouseDown(button());
    fireEvent.mouseUp(button());
    raise("Failed", "error");
    expect(shown()).toEqual(["Saved", "Removed", "Failed"]);
  });

  it("a press that never ends (a scroll, an alert, a release outside the window) holds it one second", () => {
    fireEvent.mouseDown(button());
    raise("Failed", "error");
    act(() => void jest.advanceTimersByTime(999));
    expect(shown()).toEqual([]);
    act(() => void jest.advanceTimersByTime(1));
    expect(shown()).toEqual(["Failed"]);
    raise("Saved"); // that press is over: the next message is not held
    expect(shown()).toEqual(["Failed", "Saved"]);
  });

  it.each([80, 160])(
    "a finger down for %i ms when a message arrives: it waits for the click",
    (ms) => {
      fireEvent.touchStart(button());
      act(() => void jest.advanceTimersByTime(ms));
      raise("Failed", "error"); // a slow save answers
      expect(shown()).toEqual([]);
      fireEvent.touchEnd(button()); // the phone sends the mouse events a moment after the finger lifts
      act(() => void jest.advanceTimersByTime(100));
      fireEvent.mouseDown(button());
      raise("Removed");
      act(() => void jest.advanceTimersByTime(400));
      expect(shown()).toEqual([]);
      fireEvent.mouseUp(button());
      expect(shown()).toEqual(["Failed", "Removed"]);
    },
  );

  it.each(["touchCancel", "pointerCancel"] as const)(
    "a scroll (%s) ends the press at once",
    (end) => {
      fireEvent.touchStart(button());
      raise("Saved");
      fireEvent[end](button());
      expect(shown()).toEqual(["Saved"]);
      raise("Removed");
      expect(shown()).toEqual(["Saved", "Removed"]);
    },
  );

  it("a touch without a click (a long press) lets the message go shortly after the lift", () => {
    fireEvent.touchStart(button());
    raise("Saved");
    fireEvent.touchEnd(button());
    expect(shown()).toEqual([]);
    act(() => void jest.advanceTimersByTime(300));
    expect(shown()).toEqual(["Saved"]);
  });

  it("two fingers lifted one after the other: the first lift never ends the second one's press", () => {
    fireEvent.touchStart(button());
    fireEvent.touchEnd(button());
    act(() => void jest.advanceTimersByTime(200));
    fireEvent.touchEnd(button()); // the second finger, its click is still to come
    raise("Saved");
    act(() => void jest.advanceTimersByTime(299));
    expect(shown()).toEqual([]);
    act(() => void jest.advanceTimersByTime(1));
    expect(shown()).toEqual(["Saved"]);
  });

  it("a drag ends the press, and a message taken back during the press never shows", () => {
    fireEvent.mouseDown(button());
    raise("Saved");
    fireEvent.dragEnd(button());
    expect(shown()).toEqual(["Saved"]);
    fireEvent.mouseDown(button());
    let id = "";
    act(() => void (id = api.toast({ title: "Removed" })));
    act(() => api.dismiss(id));
    fireEvent.mouseUp(button());
    expect(shown()).toEqual(["Saved"]);
  });
});
