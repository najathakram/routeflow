import * as React from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { SetupTab } from "./SetupTab";
import { SNAPSHOT, TENANT, eff, reg } from "./setup.fixtures";

jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn() }),
}));
const mockWrite = jest.fn();
jest.mock("@/lib/platform-admin/features", () => ({
  writeTenantFeatureConfig: (...a: unknown[]) => mockWrite(...a),
}));
const mockLoad = jest.fn();
jest.mock("./setup-data", () => ({ loadSetup: (id: string) => mockLoad(id) }));

beforeEach(() => {
  mockLoad.mockReset();
  mockLoad.mockResolvedValue(SNAPSHOT);
});

async function features() {
  render(<SetupTab {...TENANT} />);
  const nav = await screen.findByRole("navigation", { name: "Sections" });
  fireEvent.click(within(nav).getByRole("button", { name: /Features/ }));
}

describe("Features section (W-1954 A2b)", () => {
  it("groups the rows by category and offers All, On, Off and Exceptions with counts", async () => {
    await features();
    for (const g of ["Selling", "Handing over", "Getting paid"]) {
      expect(screen.getByRole("heading", { level: 3, name: g })).toBeInTheDocument();
    }
    expect(screen.getByRole("button", { name: "All 5" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "On 3" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Off 2" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Exceptions 2" })).toBeInTheDocument();
  });

  it("a setting with a mode set reads On: why it's on, the On count, no switch (W-2650)", async () => {
    mockLoad.mockResolvedValue({
      ...SNAPSHOT,
      registry: [
        ...SNAPSHOT.registry,
        reg("promotions", "Promotions", {
          config: {
            fallbackMode: "off",
            modes: [
              { key: "off", label: "Off", lifecycle: "ga" },
              { key: "on", label: "On", lifecycle: "ga" },
            ],
          },
          grant: { override: false, plan: false, mode: true },
        } as never),
      ],
      effective: [
        ...SNAPSHOT.effective,
        eff("promotions", {
          served: false,
          mode: { value: "on", effective: "on", source: "TENANT", allowed: ["on"], blocked: [] },
        }),
      ],
    });
    await features();
    fireEvent.click(screen.getByRole("button", { name: "On 4" }));
    fireEvent.click(screen.getByRole("button", { name: "Promotions" }));
    expect(screen.getByText("Why it's on")).toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: "Promotions" })).toBeNull();
  });

  it("the Exceptions filter lists exceptions and, under their own heading, the ones that ended", async () => {
    await features();
    fireEvent.click(screen.getByRole("button", { name: "Exceptions 2" }));
    expect(screen.getByText("Buyer portal")).toBeInTheDocument();
    expect(screen.queryByText("Routes and drivers")).toBeNull();
    expect(
      screen.getByRole("heading", { level: 3, name: "Ended in the last 30 days" }),
    ).toBeInTheDocument();
    expect(screen.getByText(/Was free until Dec 1, 2026, now ended/)).toBeInTheDocument();
  });

  it("the switch stages: row, section badge and bar update; flipping back unstages", async () => {
    await features();
    expect(screen.queryByRole("region", { name: "Unsaved changes" })).toBeNull();
    fireEvent.click(screen.getByRole("switch", { name: "Buyer portal" }));
    expect(
      screen.getByText("Off → On · not saved".replace("Off → On", "On → Off")),
    ).toBeInTheDocument();
    expect(screen.getByText("1 change not saved")).toBeInTheDocument();
    expect(
      within(screen.getByRole("navigation", { name: "Sections" })).getByRole("button", {
        name: /Features/,
      }),
    ).toHaveTextContent("1");
    fireEvent.click(screen.getByRole("switch", { name: "Buyer portal" }));
    expect(screen.queryByText("1 change not saved")).toBeNull();
  });

  it("a grant outside the plan needs an answer, and the bar counts it", async () => {
    await features();
    fireEvent.click(screen.getByRole("switch", { name: "Repeat invoices" }));
    expect(
      screen.getByText("1 change not saved · Repeat invoices: choose how long it's free"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^30 days/ }));
    expect(screen.getByText("1 change not saved")).toBeInTheDocument();
  });

  it("Discard puts nothing on the rows and offers Put Back", async () => {
    await features();
    fireEvent.click(screen.getByRole("switch", { name: "Buyer portal" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(screen.queryByText("1 change not saved")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Discarded 1 change.");
    fireEvent.click(screen.getByRole("button", { name: "Put Back" }));
    expect(screen.getByText("1 change not saved")).toBeInTheDocument();
  });

  it("keyboard focus lands on a stable target after Discard, an end choice, and Change", async () => {
    await features();
    fireEvent.click(screen.getByRole("switch", { name: "Buyer portal" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Put Back" }));
    fireEvent.click(screen.getByRole("button", { name: "Put Back" }));
    expect(document.activeElement).toBe(screen.getByRole("switch", { name: "Buyer portal" }));
    fireEvent.click(screen.getByRole("switch", { name: "Buyer portal" }));
    fireEvent.click(screen.getByRole("switch", { name: "Repeat invoices" }));
    fireEvent.click(screen.getByRole("button", { name: /^30 days/ }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Change" }));
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /^14 days/ }));
  });

  it("the live region says the staged sentence", async () => {
    await features();
    fireEvent.click(screen.getByRole("switch", { name: "Buyer portal" }));
    expect(screen.getByRole("status")).toHaveTextContent(
      "Acme Supply loses Buyer portal right away.",
    );
  });
});

describe("unfinished features on screen (W-2545 R1)", () => {
  const config = {
    fallbackMode: "unset",
    modes: [
      { key: "unset", label: "Not configured", lifecycle: "ga" },
      { key: "child_skus", label: "Child products", lifecycle: "ga" },
    ],
  };
  const NAME = "Product varieties";
  /** One setting with modes beside the five plain rows; `stored` is the business's own choice. */
  const snap = (stored: string | null, refused = true) => ({
    ...SNAPSHOT,
    registry: [
      ...SNAPSHOT.registry,
      reg("catalog_varieties", NAME, {
        config,
        grant: { override: false, plan: false, mode: true },
        ...(refused ? { incomplete: { missing: "m", plain: "Plain.", refuse: true } } : {}),
      } as never),
    ],
    effective: [
      ...SNAPSHOT.effective,
      eff("catalog_varieties", {
        serving: true,
        served: true,
        mode: {
          value: stored ?? "unset",
          effective: stored ?? "unset",
          source: stored ? "TENANT" : "REGISTRY_DEFAULT",
          allowed: ["child_skus"],
          blocked: [],
        },
      }),
    ],
  });
  const confirmChoice = (radio: string) => {
    fireEvent.click(screen.getByRole("radio", { name: radio }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
  };
  const summary = () => screen.getByText("Nothing to set here (1)");

  beforeEach(() => {
    mockWrite.mockReset();
    mockWrite.mockResolvedValue({});
  });

  it("nothing chosen: the section list and the All and On chips count the same rows", async () => {
    mockLoad.mockResolvedValue(snap(null));
    await features();
    const nav = screen.getByRole("navigation", { name: "Sections" });
    expect(within(nav).getByRole("button", { name: /Features/ })).toHaveTextContent("3 of 5 on");
    expect(screen.getByRole("button", { name: "All 5" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "On 3" })).toBeInTheDocument();
    expect(within(summary().closest("details")!).getByText(NAME)).toBeInTheDocument();
  });

  it("turning a refused choice off says so and moves focus to the fold summary", async () => {
    mockLoad.mockResolvedValueOnce(snap("child_skus")).mockResolvedValue(snap(null));
    await features();
    // open already: the way to turn it off is on the screen
    confirmChoice("Not set: works as today");
    expect(
      await screen.findByText("Turned off. You can turn it on again when it's ready."),
    ).toHaveAttribute("role", "status");
    expect(document.activeElement).toBe(summary().closest("summary"));
  });

  it("under a filter that hides the fold, focus moves to the section heading", async () => {
    mockLoad.mockResolvedValueOnce(snap("child_skus")).mockResolvedValue(snap(null));
    await features();
    fireEvent.click(screen.getByRole("button", { name: /^On / }));
    confirmChoice("Not set: works as today");
    await screen.findByText("Turned off. You can turn it on again when it's ready.");
    expect(document.activeElement).toBe(screen.getByRole("heading", { level: 2 }));
  });

  it("a refused save is still said after the re-read folds the row", async () => {
    mockWrite.mockRejectedValue({ response: { data: { code: "FEATURE_NOT_READY" } } });
    mockLoad.mockResolvedValueOnce(snap(null, false)).mockResolvedValue(snap(null));
    await features();
    fireEvent.click(screen.getByRole("button", { name: NAME }));
    confirmChoice("Child products");
    expect(
      await screen.findByText(
        `${NAME} isn't ready yet, so it can't be turned on. Nothing was saved.`,
      ),
    ).toHaveAttribute("role", "status");
    expect(screen.queryByRole("radio", { name: "Child products" })).toBeNull();
    expect(document.activeElement).toBe(summary().closest("summary"));
  });
});
