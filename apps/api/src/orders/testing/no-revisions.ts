/** W-3487: staff's Merge reads the order's revision before it folds: here nobody has edited the order. */
export const noRevisions = {
  forTenant: () => ({ orderRevision: { aggregate: async () => ({}) } }),
};
