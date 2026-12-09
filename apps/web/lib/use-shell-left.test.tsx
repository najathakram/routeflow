import * as React from "react";
import { render, screen } from "@testing-library/react";
import { useShellLeft } from "./use-shell-left";

/** W-1870 PR-7 P2: a fixed bar starts at the shell's scroller, so it follows the rail open or collapsed. */
function Bar() {
  const left = useShellLeft();
  return <div data-testid="bar" style={{ left }} />;
}

function withMain(left: number) {
  const main = document.createElement("main");
  main.id = "main-content";
  main.getBoundingClientRect = () => ({ left }) as DOMRect;
  document.body.appendChild(main);
  return main;
}

afterEach(() => document.getElementById("main-content")?.remove());

describe("useShellLeft", () => {
  it("is the open rail's width when the sidebar is open", () => {
    withMain(240);
    render(<Bar />);
    expect(screen.getByTestId("bar").style.left).toBe("240px");
  });

  it("is the collapsed rail's width when the sidebar is collapsed", () => {
    withMain(64);
    render(<Bar />);
    expect(screen.getByTestId("bar").style.left).toBe("64px");
  });

  it("is 0 with no shell (a drawer below lg, or a bare page)", () => {
    render(<Bar />);
    expect(screen.getByTestId("bar").style.left).toBe("0px");
  });
});

describe("useShellLeft timing", () => {
  it("measures in a layout effect, so the bar never paints at left 0 first", () => {
    const layout = jest.spyOn(React, "useLayoutEffect");
    const passive = jest.spyOn(React, "useEffect");
    withMain(240);
    let useHook!: typeof useShellLeft;
    jest.isolateModules(() => {
      jest.doMock("react", () => React);
      useHook = require("./use-shell-left").useShellLeft;
    });
    function Probe() {
      return <div data-testid="p" style={{ left: useHook() }} />;
    }
    render(<Probe />);
    expect(layout).toHaveBeenCalled();
    expect(passive).not.toHaveBeenCalled();
    expect(screen.getByTestId("p").style.left).toBe("240px");
    jest.restoreAllMocks();
  });
});
