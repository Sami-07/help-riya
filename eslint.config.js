import js from "@eslint/js";
import next from "eslint-config-next/core-web-vitals";
import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";

export default defineConfig(
  globalIgnores([
    ".claude",
    "database/generated",
    "dashboard/.next",
    "dashboard/next-env.d.ts",
  ]),
  js.configs.recommended,
  {
    files: ["dashboard/**/*.{ts,tsx}"],
    extends: [next],
    settings: { next: { rootDir: "dashboard" } },
  },
  {
    files: ["**/*.{ts,tsx}"],
    extends: [tseslint.configs.strictTypeChecked],
    languageOptions: { parserOptions: { projectService: true } },
  },
);
