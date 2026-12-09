import { render, screen } from "@testing-library/react";
import { useFocusReturn } from "./useFocusReturn";

/** The dialog hands focus back to its opener; with the opener gone, to the fallback (W-1870 r2 FEEL-1). */
const closeEvent = () => new Event("focus", { cancelable: true });

describe("useFocusReturn", () => {
  function setup() {
    let fr!: ReturnType<typeof useFocusReturn>;
    function Probe({ show = true }: { show?: boolean }) {
      fr = useFocusReturn(() => document.getElementById("more"));
      return (
        <div>
          {show && <button id="opener">Open</button>}
          <button id="more">More actions</button>
        </div>
      );
    }
    const view = render(<Probe />);
    return { fr: () => fr, view, Probe };
  }

  it("returns focus to the opener and stops the library's own restore", () => {
    const { fr } = setup();
    screen.getByText("Open").focus();
    fr().onOpenAutoFocus();
    (document.activeElement as HTMLElement).blur();
    const ev = closeEvent();
    fr().onCloseAutoFocus(ev);
    expect(ev.defaultPrevented).toBe(true);
    expect(screen.getByText("Open")).toHaveFocus();
  });

  it("falls back to More actions when the opener is gone", () => {
    const { fr, view, Probe } = setup();
    screen.getByText("Open").focus();
    fr().onOpenAutoFocus();
    view.rerender(<Probe show={false} />);
    const gone = document.getElementById("opener");
    expect(gone).toBeNull();
    const ev = closeEvent();
    fr().onCloseAutoFocus(ev);
    expect(screen.getByText("More actions")).toHaveFocus();
  });

  it("with no fallback and no opener it leaves the event alone", () => {
    let fr!: ReturnType<typeof useFocusReturn>;
    function P() {
      fr = useFocusReturn();
      return null;
    }
    render(<P />);
    const ev = closeEvent();
    fr.onCloseAutoFocus(ev);
    expect(ev.defaultPrevented).toBe(false);
  });
});
