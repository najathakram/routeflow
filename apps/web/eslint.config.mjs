import { readFileSync } from "fs";
import { dirname } from "path";
import { fileURLToPath } from "url";
import { FlatCompat } from "@eslint/eslintrc";

import noRawServerMessage, { PINNED_HANDLERS } from "./eslint-rules/no-raw-server-message.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const compat = new FlatCompat({
  baseDirectory: __dirname,
});

/** @type {import("eslint").Linter.Config[]} */
const config = [
  // `next/core-web-vitals` only — the rule set apps/web has actually been linted
  // with all along (Next 14's `next lint` ignored this flat config and read
  // `.eslintrc.json`). Next 15's `next lint` discovers flat config first, so this
  // file is now live; adding `next/typescript` here would newly surface ~360
  // @typescript-eslint errors and is a separate piece of work, not part of the
  // Next 15 upgrade.
  ...compat.extends("next/core-web-vitals"),
  // W-1952: the raw server message ratchet (replaces lib/raw-message-scan.ts). Test files are exempt, as the scanner exempted them.
  {
    files: ["**/*.{ts,tsx}"],
    ignores: ["**/*.{test,spec}.{ts,tsx}", "e2e/**"],
    plugins: { rf: { rules: { "no-raw-server-message": noRawServerMessage } } },
    rules: {
      "rf/no-raw-server-message": [
        "error",
        {
          root: __dirname,
          allowlist: JSON.parse(
            readFileSync(`${__dirname}/lib/raw-message-allowlist.json`, "utf8"),
          ),
          pins: PINNED_HANDLERS,
        },
      ],
    },
  },
  {
    rules: {
      // Enforce consistent import order
      "no-console": "warn",
    },
  },
];

export default config;
