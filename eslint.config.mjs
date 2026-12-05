import js from "@eslint/js"
import eslintPluginPrettierRecommended from "eslint-plugin-prettier/recommended"
import globals from "globals"
import tseslint from "typescript-eslint"

export default tseslint.config(
  {
    ignores: [
      "build/**",
      "dist/**",
      "ideas/**",
      "node_modules/**",
      "out/**",
      "tests/**",
      "NetscriptDefinitions.d.ts",
      // Bundled from *.entry.ts at every dev start / bench run (gitignored); linting the output
      // only reports the bundler's own code as problems.
      "src/dnet/solvers/solverWorker.js",
      "src/libraries/stock/simWorker.js",
    ],
  },
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    rules: {
      "no-constant-condition": "off",
    },
  },
  // Bitburner scripts run in the game's runtime, which is browser-like.
  {
    files: ["src/**/*.{js,ts}"],
    languageOptions: { globals: globals.browser },
    rules: {
      // A re-export breaks the game's RAM calculation. For an `import` the game resolves the
      // specifier (stripping a leading "/"), but for `export { x } from "..."` it queues the
      // specifier verbatim and looks it up unchanged, so "/libraries/y.js" never matches the
      // stored "libraries/y.js" and running any importer fails with "does not exist on server"
      // even though the file is on home. Nothing in the upload path can repair it.
      "no-restricted-syntax": [
        "error",
        {
          selector: 'ExportAllDeclaration:not([exportKind="type"])',
          message:
            "`export * from` cannot be RAM-calculated in the game (the specifier is never resolved). Import the names and export them locally. Type-only re-exports are allowed.",
        },
        {
          selector: 'ExportNamedDeclaration[source]:not([exportKind="type"])',
          message:
            "`export { x } from ...` cannot be RAM-calculated in the game (the specifier is never resolved). Use `import { x } from './y.js'` and then `export { x }`. Type-only re-exports are allowed. See docs/AGENTS.md, Viteburner import paths.",
        },
      ],
    },
  },
  // Bench tools and the shared web UI helpers run in a browser page.
  {
    files: ["bench/**/*.{js,mjs,ts}", "webui/**/*.js"],
    languageOptions: { globals: globals.browser },
  },
  // Node-side tooling: the engine, the bench CLIs and build scripts.
  {
    files: ["bench/**/*.{js,mjs}", "docs/**/*.{js,mjs}", "ipvgo-engine/**/*.{js,mjs,cjs}", "*.{js,mjs,cjs}"],
    languageOptions: { globals: globals.node },
  },
  // Type-aware linting for everything the TS project covers. kingOfTheHillBench.ts is only
  // ever run through esbuild, so it stays out of tsconfig and needs a default project.
  {
    files: ["src/**/*.{js,ts}", "bench/**/*.ts", "*.mts"],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        projectService: { allowDefaultProject: ["bench/koth/kingOfTheHillBench.ts"] },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
    },
  },
  // Last: turns off the rules that would fight with prettier.
  eslintPluginPrettierRecommended
)
