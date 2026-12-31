/** W-3743: what became of new products whose names fit a family that exists. */
export interface FamilyRef {
  id: string;
  name: string;
}

export interface FamilyJoinDto {
  /** The Undo of all that joined (POST /products/family-links/undo). */
  linkId: string;
  joined: Array<{ id: string; name: string; family: FamilyRef }>;
  /** Saved, on their own: a person chooses. `flavor` is what a link to one of the families stores beside the name. */
  unsure: Array<{
    id: string;
    name: string;
    flavor: string;
    /** "taken": the family (the only one named) has a product with this name, so it can't be added. */
    why: "families" | "box" | "pack" | "name" | "taken" | "failed";
    families: FamilyRef[];
  }>;
}
