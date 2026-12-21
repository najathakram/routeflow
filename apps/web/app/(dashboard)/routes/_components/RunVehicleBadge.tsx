/**
 * W-2480: a small pill on the active-run row naming the vehicle the run's driver drives. The vehicle lives on
 * the driver profile, so a run with no driver, or a driver with no vehicle details, shows nothing.
 */
import * as React from "react";
import { Badge } from "@routeflow/ui/web";

export interface RunVehicleSource {
  vehicleMake?: string | null;
  vehicleModel?: string | null;
  vehiclePlate?: string | null;
}

/** "Ford Transit · AB12", or whichever of make/model and plate is set; null when none is. */
export function vehicleLabel(driver: RunVehicleSource | null | undefined): string | null {
  const name = [driver?.vehicleMake, driver?.vehicleModel]
    .map((p) => p?.trim())
    .filter(Boolean)
    .join(" ");
  const plate = driver?.vehiclePlate?.trim() ?? "";
  return [name, plate].filter(Boolean).join(" · ") || null;
}

export function RunVehicleBadge({ driver }: { driver: RunVehicleSource | null | undefined }) {
  const label = vehicleLabel(driver);
  if (!label) return null;
  // `truncate` on the inner span keeps a long label to one line inside the card (390 px phone).
  return (
    <Badge
      variant="neutral"
      aria-label={`Vehicle: ${label}`}
      title={label}
      className="mt-1 max-w-full"
    >
      <span className="min-w-0 truncate normal-case">{label}</span>
    </Badge>
  );
}
