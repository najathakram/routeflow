import * as React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { SetupTab } from "./SetupTab";
import { SNAPSHOT, TENANT } from "./setup.fixtures";

jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn() }),
}));
const mockLoad = jest.fn();
jest.mock("./setup-data", () => ({ loadSetup: (id: string) => mockLoad(id) }));

beforeEach(() => mockLoad.mockReset());

describe("SetupTab states (W-1954 A2a)", () => {
  it("loading holds the layout with skeleton rows and says it is loading", () => {
    mockLoad.mockReturnValue(new Promise(() => {}));
    render(<SetupTab {...TENANT} />);
    expect(screen.getByRole("status", { name: "Loading Setup" })).toHaveAttribute(
      "aria-busy",
      "true",
    );
  });

  it("a failed read says nothing changed and offers Try Again, which reads again", async () => {
    mockLoad.mockRejectedValueOnce(new Error("boom"));
    mockLoad.mockResolvedValueOnce(SNAPSHOT);
    render(<SetupTab {...TENANT} />);
    expect(
      await screen.findByText(
        "Setup didn't load. Nothing was changed for Acme Supply. Try again in a minute.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/boom/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try Again" }));
    expect(await screen.findByRole("navigation", { name: "Sections" })).toBeInTheDocument();
    expect(mockLoad).toHaveBeenCalledTimes(2);
  });

  it("reads once for the page, for this tenant only", async () => {
    mockLoad.mockResolvedValue(SNAPSHOT);
    render(<SetupTab {...TENANT} />);
    await waitFor(() =>
      expect(screen.getByRole("navigation", { name: "Sections" })).toBeInTheDocument(),
    );
    expect(mockLoad).toHaveBeenCalledTimes(1);
    expect(mockLoad).toHaveBeenCalledWith("tenant-1");
  });
});
