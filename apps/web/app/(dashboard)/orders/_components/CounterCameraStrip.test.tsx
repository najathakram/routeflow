import * as React from "react";
import { act, render } from "@testing-library/react";
import { CounterCameraStrip, useCameraScanEngine } from "./CounterCameraStrip";

/**
 * SA-1059: the strip's clock, on its own. The screen-level rows (CounterSaleScreen.camera.test.tsx) prove the behaviour end to
 * end; these pin the clock's arithmetic and that a dropped frame costs no render after the first.
 */
jest.mock("./scan/useContinuousScanCamera", () => ({
  useContinuousScanCamera: (opts: { onDetect: (code: string) => void }) => {
    captured.onDetect = opts.onDetect;
    return {
      videoRef: { current: null },
      torchAvailable: false,
      torchOn: false,
      toggleTorch: () => undefined,
      refocus: () => undefined,
      error: captured.error,
      retry: captured.retry,
    };
  },
}));
const captured: {
  onDetect: ((code: string) => void) | null;
  error: string | null;
  retry: jest.Mock;
} = { onDetect: null, error: null, retry: jest.fn() };

describe("CounterCameraStrip renders", () => {
  it("a dropped frame re-renders the strip once (the note appears), not once per frame", () => {
    let commits = 0;
    function Harness() {
      const engine = useCameraScanEngine();
      return (
        <React.Profiler id="strip" onRender={() => void (commits += 1)}>
          <CounterCameraStrip
            engine={engine}
            enabled
            frameBlocked={() => true}
            onCode={() => undefined}
          />
        </React.Profiler>
      );
    }
    const { getByText } = render(<Harness />);
    const base = commits;
    for (let i = 0; i < 25; i += 1) act(() => captured.onDetect!("200000000001"));
    expect(getByText("Camera paused")).toBeInTheDocument();
    expect(commits - base).toBe(1);
  });
});

describe("W-3137: the camera could not start", () => {
  afterEach(() => {
    captured.error = null;
  });
  it("a working camera carries the regular order's aim line", () => {
    captured.error = null;
    function Harness() {
      const engine = useCameraScanEngine();
      return (
        <CounterCameraStrip engine={engine} enabled frameBlocked={() => false} onCode={jest.fn()} />
      );
    }
    expect(render(<Harness />).getByText("Align barcode within the box")).toBeInTheDocument();
  });

  it("shows the reason with a 44 px Try again that asks the camera again", () => {
    captured.error = "The camera is already in use by another app or tab.";
    function Harness() {
      const engine = useCameraScanEngine();
      return (
        <CounterCameraStrip engine={engine} enabled frameBlocked={() => false} onCode={jest.fn()} />
      );
    }
    const { getByText, getByRole } = render(<Harness />);
    expect(getByRole("alert")).toHaveTextContent(captured.error);
    const button = getByRole("button", { name: "Try again" });
    expect(button.className).toMatch(/\bmin-h-11\b/);
    button.focus();
    act(() => button.click());
    expect(captured.retry).toHaveBeenCalledTimes(1);
    expect(document.activeElement).not.toBe(document.body);
  });
});
