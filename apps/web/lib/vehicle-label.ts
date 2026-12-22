export interface VehicleSource {
  vehicleMake?: string | null;
  vehicleModel?: string | null;
  vehicleColour?: string | null;
  vehiclePlate?: string | null;
}

/** "Ford · Transit · White · AB12": whichever of make, model, colour and plate are set; null when none is. */
export function vehicleLabel(driver: VehicleSource | null | undefined): string | null {
  const parts = [
    driver?.vehicleMake,
    driver?.vehicleModel,
    driver?.vehicleColour,
    driver?.vehiclePlate,
  ]
    .map((p) => p?.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : null;
}
