/** @type {import('jest').Config} */
module.exports = {
  preset: "ts-jest",
  // #2671: a per-worktree cache (dies with the worktree), never the shared OS-temp jest cache.
  cacheDirectory: "<rootDir>/.jest-cache",
  testEnvironment: "node",
  // Campaign gate artifact — see scripts/jest-campaign-reporter.cjs.
  reporters: [
    "default",
    ["<rootDir>/../../scripts/jest-campaign-reporter.cjs", { artifact: "mobile" }],
  ],
  // Only run the pure-logic unit tests — not the Expo/RN component files
  testMatch: ["**/__tests__/**/*.test.ts"],
  // ts-jest config (new flat style, also supported via globals for compat)
  transform: {
    // react-navigation ships ESM only; the remove-guard test drives its real core/routers.
    "node_modules[\\\\/](@react-navigation|use-latest-callback|nanoid)[\\\\/].+\\.js$": [
      "ts-jest",
      {
        tsconfig: { allowJs: true, esModuleInterop: true, module: "commonjs", target: "es2020" },
        diagnostics: false,
      },
    ],
    "^.+\\.tsx?$": [
      "ts-jest",
      {
        tsconfig: {
          strict: false,
          // W-830: the render tests of app/_layout.tsx and the redirect screens compile real .tsx.
          jsx: "react-jsx",
          esModuleInterop: true,
          allowSyntheticDefaultImports: true,
          moduleResolution: "node",
        },
        diagnostics: false,
      },
    ],
  },
  // Look for modules in the monorepo root node_modules as well
  moduleDirectories: ["node_modules", "../../node_modules"],
  // Map packages that can't run in a plain Node environment
  moduleNameMapper: {
    // Resolve the shared money-math package to its SOURCE (outside node_modules,
    // so transformIgnorePatterns does not apply) — tests must not depend on
    // whether `dist/` has been built.
    "^@routeflow/pricing$": "<rootDir>/../../packages/pricing/src/index.ts",
    // Same reason for the scan engine: resolve to SOURCE, no build step to depend on.
    "^@routeflow/scanning$": "<rootDir>/../../packages/scanning/src/index.ts",
    // Same reason for the shared return-state helpers: resolve to SOURCE, no build step to depend on.
    "^@routeflow/returns$": "<rootDir>/../../packages/returns/src/index.ts",
    // B910: the sentinel-email helpers live in the shared types package, but the
    // PACKAGE ROOT is stubbed below (its index pulls the whole DTO surface), so
    // lib/internal-email.ts re-exports the SUBPATH module — resolve that one to
    // SOURCE, same as pricing/scanning/returns.
    "^@routeflow/types/internal-email$": "<rootDir>/../../packages/types/internal-email.ts",
    // SA-1098 PR-2a: the stop-completion key rule, shared with the web driver screen (package root is stubbed).
    "^@routeflow/types/stop-completion-key$":
      "<rootDir>/../../packages/types/stop-completion-key.ts",
    // SA-714: the pure staff "Backorder" tag rule, same subpath trick (the package root is stubbed).
    "^@routeflow/types/order-line-backorder$":
      "<rootDir>/../../packages/types/order-line-backorder.ts",
    // SA-767 L-2.4 D: the stock-count commit copy, same subpath trick (the package root is stubbed).
    "^@routeflow/types/stock-count-commit-copy$":
      "<rootDir>/../../packages/types/stock-count-commit-copy.ts",
    // SA-1547 M1: the live-payments-off sentence (pure), same subpath trick (the package root is stubbed).
    "^@routeflow/types/live-payments-off-copy$":
      "<rootDir>/../../packages/types/live-payments-off-copy.ts",
    // SA-1547 PR-5a: the plan-pick refusal sentences (pure), same subpath trick.
    "^@routeflow/types/plan-pick-copy$": "<rootDir>/../../packages/types/plan-pick-copy.ts",
    // SA-1553 r1: the refund toast words shared with web, same subpath trick (the package root is stubbed).
    "^@routeflow/types/refund-credit-copy$": "<rootDir>/../../packages/types/refund-credit-copy.ts",
    // W-1477 S3b: the PO send words shared with web, same subpath trick (the package root is stubbed).
    "^@routeflow/types/po-send-copy$": "<rootDir>/../../packages/types/po-send-copy.ts",
    // SA-776: the shared read-only copy composer, same subpath trick (the package root is stubbed).
    "^@routeflow/types/read-only-copy$": "<rootDir>/../../packages/types/read-only-copy.ts",
    // SA-1299 P4: the shared payment-refusal sentences (web + mobile), same subpath trick.
    "^@routeflow/types/payment-refusal-copy$":
      "<rootDir>/../../packages/types/payment-refusal-copy.ts",
    // W-1568: the shared bill-scan refusal sentences (pure), same subpath trick.
    "^@routeflow/types/scan-refusal-copy$": "<rootDir>/../../packages/types/scan-refusal-copy.ts",
    // CQ-06: the shared license-refusal sentence (it imports only the pure error-code constants), same subpath trick.
    "^@routeflow/types/regulated-auth-copy$":
      "<rootDir>/../../packages/types/regulated-auth-copy.ts",
    // B149 / B186: the shared regulated-refusal lines per reason (pure), same subpath trick.
    "^@routeflow/types/regulated-pod-copy$": "<rootDir>/../../packages/types/regulated-pod-copy.ts",
    // B330: the shared licence-validity rule (pure, Intl only), same subpath trick.
    "^@routeflow/types/licence-validity$": "<rootDir>/../../packages/types/licence-validity.ts",
    // H5: the shared estimate tax-basis notice (pure), same subpath trick.
    "^@routeflow/types/estimate-tax-basis$": "<rootDir>/../../packages/types/estimate-tax-basis.ts",
    // Row 485: the pure sale-retry rule (definitive refusal, per-attempt key), same subpath trick.
    "^@routeflow/types/sale-attempt$": "<rootDir>/../../packages/types/sale-attempt.ts",
    // #2088: the shared invoice re-email copy + states (pure), same subpath trick.
    "^@routeflow/types/invoice-send-state$": "<rootDir>/../../packages/types/invoice-send-state.ts",
    // SA-824: the shared payment submit-key rule (builds on sale-attempt), same subpath trick.
    "^@routeflow/types/payment-submit-key$": "<rootDir>/../../packages/types/payment-submit-key.ts",
    // Row 498: the shared duplicate-payment-reference copy and 409 reader (pure), same subpath trick.
    "^@routeflow/types/payment-ref-copy$": "<rootDir>/../../packages/types/payment-ref-copy.ts",
    // I-120: the shared credit-over-limit sentence (pure, no imports), same subpath trick.
    "^@routeflow/types/credit-over-limit-copy$":
      "<rootDir>/../../packages/types/credit-over-limit-copy.ts",
    // I-120: the shared Counter sale / Store pickup / Complete at counter words (pure, no imports), same subpath trick.
    "^@routeflow/types/counter-copy$": "<rootDir>/../../packages/types/counter-copy.ts",
    // W-1487: the one payment-terms table (pure, no imports), same subpath trick.
    "^@routeflow/types/payment-terms$": "<rootDir>/../../packages/types/payment-terms.ts",
    // W-1470 PR-3: the two-fact invoice status (imports the status table, relative only), same subpath trick.
    "^@routeflow/types/invoice-status-two-fact$":
      "<rootDir>/../../packages/types/invoice-status-two-fact.ts",
    // W-769: the shared no-longer-fits sentence (pure, no imports), same subpath trick.
    "^@routeflow/types/no-longer-fits-copy$":
      "<rootDir>/../../packages/types/no-longer-fits-copy.ts",
    // M8: the shared shipment save rule + not-shipped line (pure, no imports), same subpath trick.
    "^@routeflow/types/shipment-save$": "<rootDir>/../../packages/types/shipment-save.ts",
    // SA-817 A: the one persisted-submit-key rule for a draft (pure, no imports), same subpath trick.
    "^@routeflow/types/draft-submit-key$": "<rootDir>/../../packages/types/draft-submit-key.ts",
    // Row 505: the fulfilment capability shape + UNSET fallback (pure, no imports), same subpath trick.
    // SA-1101: the shared terminal-order-status lists (pure, no imports), same subpath trick.
    "^@routeflow/types/api/enums$": "<rootDir>/../../packages/types/api/enums.ts",
    // B1579: the clearable invoice text rule (pure), shared with web; same subpath trick (the package root is stubbed).
    "^@routeflow/types/api/invoice-text-field$":
      "<rootDir>/../../packages/types/api/invoice-text-field.ts",
    "^@routeflow/types/api/estimate-moves$": "<rootDir>/../../packages/types/api/estimate-moves.ts",
    "^@routeflow/types/api/restrictions$": "<rootDir>/../../packages/types/api/restrictions.ts",
    "^@routeflow/types/api/product-name$": "<rootDir>/../../packages/types/api/product-name.ts",
    "^@routeflow/types/api/finance$": "<rootDir>/../../packages/types/api/finance.ts",
    "^@routeflow/types/api/fulfilment$": "<rootDir>/../../packages/types/api/fulfilment.ts",
    // W-1498: the insight period presets + insightPeriodFrom (pure; same subpath trick).
    "^@routeflow/types/api/analytics-insights$":
      "<rootDir>/../../packages/types/api/analytics-insights.ts",
    "^expo-secure-store$": "<rootDir>/__tests__/__mocks__/expo-secure-store.js",
    // #2653: the shell bridge is pure TS (zod only) — resolve it to SOURCE, ahead of the ui stub.
    "^@routeflow/ui/shell-bridge$": "<rootDir>/../../packages/ui/src/shell-bridge.ts",
    "^@routeflow/ui/(.*)$": "<rootDir>/__tests__/__mocks__/@routeflow/ui.js",
    "^@routeflow/types$": "<rootDir>/__tests__/__mocks__/@routeflow/types.js",
  },
  // Avoid trying to transform node_modules (except socket.io-client which ships ESM)
  transformIgnorePatterns: [
    "node_modules[\\\\/](?!(socket\\.io-client|engine\\.io-client|@react-navigation[\\\\/]core|@react-navigation[\\\\/]routers|use-latest-callback|nanoid)[\\\\/])",
  ],
};
