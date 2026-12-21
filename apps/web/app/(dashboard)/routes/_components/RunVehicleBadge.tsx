/**
 * W-2480: a small pill on the active-run row naming the vehicle the run's driver drives. The vehicle lives on
 * the driver profile, so a run with no driver, or a driver with no vehicle details, shows nothing.
 */
import * as React from "react";
import { Badge } from "@routeflow/ui/web";
import { vehicleLabel, type VehicleSource } from "@/lib/vehicle-label";

export function RunVehicleBadge({ driver }: { driver: VehicleSource | null | undefined }) {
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
