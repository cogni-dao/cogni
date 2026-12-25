// UI GOVERNANCE ONLY
// All other linting (TS, imports, React, a11y, boundaries, etc.) handled by Biome
// ESLint reduced to: UI token governance + Tailwind rules + no-inline-styles + chain governance
import tsParser from "@typescript-eslint/parser";
import chainGovernance from "./eslint/chain-governance.config.mjs";
import tests from "./eslint/tests.config.mjs";
import uiGovernance, {
  FEATURES_RESTRICTED_IMPORT_PATTERNS,
} from "./eslint/ui-governance.config.mjs";

/** @type {import('eslint').Linter.Config[]} */
export default [
  // Global ignores - no rules, just paths ESLint should skip
  {
    ignores: [
      ".next/**",
      "out/**",
      "dist/**",
      "coverage/**",
      "*.d.ts",
      "**/*.gen.*",
      "node_modules/**",
      "commitlint.config.cjs",
      "*.config.cjs",
      "test*/**/fixtures/**",
      "**/__arch_probes__/**",
      "nodes/*/app/src/components/reui/**",
      "**/*.md",
      "**/*.css",
      "**/.env*",
      "**/*.yaml",
      "**/*.yml",
    ],
  },
  // Parser config for UI files ONLY - no rules, just enables TS/JSX parsing
  {
    files: [
      "nodes/*/app/src/**/*.{ts,tsx}",
      "tests/**/*.{ts,tsx}",
      "nodes/*/app/tests/**/*.{ts,tsx}",
    ],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaVersion: "latest",
        sourceType: "module",
        ecmaFeatures: {
          jsx: true,
        },
      },
    },
  },
  ...uiGovernance,
  ...chainGovernance,
  {
    files: ["nodes/operator/app/src/features/node-deploy/**/*.{ts,tsx}"],
    ignores: ["**/*.{test,spec}.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "fs",
              message:
                "node-deploy feature modules stay pure; receive catalog or repo-spec data from callers via ports or facades.",
            },
            {
              name: "node:fs",
              message:
                "node-deploy feature modules stay pure; receive catalog or repo-spec data from callers via ports or facades.",
            },
            {
              name: "fs/promises",
              message:
                "node-deploy feature modules stay pure; receive catalog or repo-spec data from callers via ports or facades.",
            },
            {
              name: "node:fs/promises",
              message:
                "node-deploy feature modules stay pure; receive catalog or repo-spec data from callers via ports or facades.",
            },
          ],
          patterns: [
            ...FEATURES_RESTRICTED_IMPORT_PATTERNS,
            {
              group: ["fs/*", "node:fs/*"],
              message:
                "node-deploy feature modules stay pure; receive catalog or repo-spec data from callers via ports or facades.",
            },
          ],
        },
      ],
    },
  },
  ...tests,
];
