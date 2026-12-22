/**
 * W-2480: the active-run row names the vehicle its driver drives, so a dispatcher sees it without opening
 * the run. The vehicle lives on the driver profile (make / model / colour / plate); a run with no driver or
 * a driver with no vehicle details shows no badge at all.
 */
import * as React from "react";
import { render, screen } from "@testing-library/react";
import { vehicleLabel } from "@/lib/vehicle-label";
import { RunVehicleBadge } from "./RunVehicleBadge";

describe("vehicleLabel (W-2480)", () => {
  it("joins make, model, colour and plate", () => {
    expect(
      vehicleLabel({ vehicleMake: "Ford", vehicleModel: "Transit", vehiclePlate: "AB12" }),
    ).toBe("Ford · Transit · AB12");
  });
  it("falls back to the plate alone, or the make and model alone", () => {
    expect(vehicleLabel({ vehiclePlate: "AB12" })).toBe("AB12");
    expect(vehicleLabel({ vehicleMake: "Ford", vehicleModel: "Transit" })).toBe("Ford · Transit");
  });
  it("is null when nothing is set, or only blanks", () => {
    expect(vehicleLabel(undefined)).toBeNull();
    expect(vehicleLabel({ vehicleMake: " ", vehiclePlate: null })).toBeNull();
  });
});

describe("RunVehicleBadge (W-2480)", () => {
  it("shows the vehicle with an accessible name", () => {
    render(
      <RunVehicleBadge
        driver={{ vehicleMake: "Ford", vehicleModel: "Transit", vehiclePlate: "AB12" }}
      />,
    );
    const badge = screen.getByLabelText("Vehicle: Ford · Transit · AB12");
    expect(badge).toHaveTextContent("Ford · Transit · AB12");
  });
  it("shows the colour in the drivers pages' format", () => {
    render(
      <RunVehicleBadge
        driver={{
          vehicleMake: "Ford",
          vehicleModel: "Transit",
          vehicleColour: "White",
          vehiclePlate: "AB12",
        }}
      />,
    );
    expect(screen.getByLabelText("Vehicle: Ford · Transit · White · AB12")).toBeInTheDocument();
  });
  it("renders nothing for a run with no vehicle", () => {
    const { container } = render(<RunVehicleBadge driver={{ vehiclePlate: "" }} />);
    expect(container).toBeEmptyDOMElement();
  });
  it("renders nothing for a run with no driver", () => {
    const { container } = render(<RunVehicleBadge driver={undefined} />);
    expect(container).toBeEmptyDOMElement();
  });
});
