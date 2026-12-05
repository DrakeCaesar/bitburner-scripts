import js from "@eslint/js"
import eslintPluginPrettierRecommended from "eslint-plugin-prettier/recommended"
import globals from "globals"
import tseslint from "typescript-eslint"

export default tseslint.config(
  {
    ignores: [
      // Legacy bundlers and watch scripts. `build/**` would also prune build/ram, which is linted.
      "build/*.js",
      "build/*.cjs",
      "build/*.mjs",
      "build/.cmake/**",
      "build/_deps/**",
      "dist/**",
      "ideas/**",
      "node_modules/**",
      "out/**",
      "tests/**",
      "NetscriptDefinitions.d.ts",
      // Bundled by build/bundle*.cjs at every dev start / bench run (gitignored); linting the
      // output only reports the bundler's own code, and edits to it are lost on the next build.
      "src/dnet/solvers/solverWorker.js",
      "src/libraries/stock/simWorker.js",
      "bench/batch/batchSimCore.mjs",
      "bench/dnet/dnetSolverBenchCore.mjs",
      "bench/dnet/labyrinthBenchCore.mjs",
      "bench/koth/kingOfTheHillBench.mjs",
      "bench/koth/kingOfTheHillCore.mjs",
      "bench/stock/stockTraderBench.mjs",
      "build/ram/core.cjs",
      // `core.js` is the bundle entry; esbuild replaces these two defines.
      "build/ram/core.js",
    ],
  },
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    rules: {
      "no-constant-condition": "off",
      // `_name` marks a binding that exists to satisfy a signature or to drop a key from an object,
      // not to be read. `ignoreRestSiblings` is what makes `{ drop, ...rest }` legal without a rename.
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrors: "none",
          ignoreRestSiblings: true,
        },
      ],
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
  // Node-side tooling: the engine, the bench CLIs, the RAM tool and the extension host.
  {
    files: [
      "bench/**/*.{js,mjs}",
      "docs/**/*.{js,mjs}",
      "build/ram/**/*.{js,cjs}",
      "vscode-extension/**/*.js",
      "ipvgo-engine/**/*.{js,mjs,cjs}",
      "*.{js,mjs,cjs}",
    ],
    languageOptions: { globals: globals.node },
    rules: {
      // These are CommonJS entry points, not TypeScript modules.
      "@typescript-eslint/no-require-imports": "off",
    },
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
