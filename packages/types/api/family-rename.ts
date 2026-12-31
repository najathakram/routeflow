/** W-3743: what a family's rename did with the complete names of its flavors (`familyRename` of PATCH /products/:id). */
export interface FamilyRenameDto {
  /** The Undo (POST /products/family-links/undo), of the family's own name too. Null when no flavor changed. */
  linkId: string | null;
  changed: number;
  /** Active flavors that kept their names: another beginning, or another product has the new name. */
  kept: Array<{ id: string; name: string }>;
}
