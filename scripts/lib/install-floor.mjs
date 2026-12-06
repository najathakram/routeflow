// The house disk floor for a tree install, shared by scripts/tree-install.mjs and scripts/fleet/session-tree.mjs.
// A leaf with no reads: session-tree needs only this number, and importing tree-install for it pulled tree-install's
// lockfile and disk-ledger reads into session-tree.test.mjs's CI path filter (scripts/ci/path-filters.test.mjs).
export const MIN_FREE_GB = 20; // linking a tree (~0.1 GB) needs this much
