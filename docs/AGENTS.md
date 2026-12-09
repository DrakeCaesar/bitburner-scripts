# Agent guide

Context for AI coding assistants working in this repository.

## Common development commands

### Prerequisites on this machine

`node` comes from **fnm**, and fnm only puts it on `PATH` per shell, via `fnm env` in the shell's own
init (`~/.bashrc`, `Microsoft.PowerShell_profile.ps1`). A shell started with `-NoProfile` — which is how
agent tool calls run PowerShell — never executes that init, so `node`/`npm`/`npx` are missing while
`pnpm` (a standalone binary in `%PNPM_HOME%\bin`) still works; `pnpm run …` then fails with
`Command "node" not found`. The fix is a real `PATH` entry instead of per-shell injection:
`%APPDATA%\fnm\aliases\default` (the junction `fnm default <version>` re-points, so it survives fnm
upgrades — unlike `%APPDATA%\fnm\node-versions\<version>\installation`, which breaks on every bump).
Interactive shells are unaffected: `fnm env` prepends its multishell dir, which still wins.

### Development and file sync

- `pnpm run dev` — Runs **viteburner**, which connects to the game, compiles TypeScript, and syncs scripts with hot reload. **Assume this is always running** — edits in `src/` appear in the game automatically; no manual copy step is needed.
- `pnpm run ram` — Prints the RAM the game would charge for every entry script, straight out of `bitburner-src` (see [docs/ram-usage.md](./ram-usage.md)). Add a name filter for one script, `--lines` for per-line attribution, `--all` for libraries.
- `pnpm run ram:extension` — Packages the VS Code extension in `vscode-extension/` (margin column, sidebar tree, status bar) into `dist/bitburner-ram-<version>.vsix`.
- `pnpm run ram:test` — The RAM invariants plus a fake-editor run of the packaged extension.

### Code quality

- `pnpm run lint` — Run prettier, eslint, and sort-package-json (auto-fixes)
- ESLint uses the flat config in `eslint.config.mjs`. `src/` and the bench TS cores are linted type-aware (TS project service), Node tooling gets Node globals, and prettier runs last as an ESLint rule. A new file that needs type info but sits outside `tsconfig.json` must be added to its `include` or to the config's `allowDefaultProject`.

### RAM cost

`pnpm run ram` is the local answer to "what will `mem` say?". It bundles the game's own `RamCalculations.ts` from the `bitburner-src` checkout (default `../bitburner-src`, override with `BITBURNER_SRC`) — the walker, the cost table and the module resolution are the game's, not a copy — and feeds it the same per-module JavaScript viteburner uploads. `--sf4`/`--bn` set the only environmental input, the Singularity surcharge. Never reimplement the walk: a hand-rolled copy is what makes third-party RAM previews drift and over-report.

### Legacy watch scripts

The `watch:*` scripts are an older alternative sync setup (`build/` + bitburner-filesync). The active workflow uses `pnpm run dev` instead.

## Architecture overview

### Bitburner game integration

This repository contains scripts for the Bitburner programming game. Scripts run inside the game environment with the Netscript API. **viteburner** (`pnpm run dev`) keeps the game connected — assume it is running when writing or editing scripts.

### File structure

- `src/` — Source TypeScript/JavaScript entry scripts (**only this folder is synced to the game**)
- `src/libraries/` — Shared modules (batching, crawling, UI helpers, dashboard, etc.)
- `dist/` — Compiled output (synced to game)
- `bench/` — Non-shipping code that measures or analyses:
  - `bench/stock/` — stock market model + benchmark CLI and GUI
  - `bench/koth/` — KingOfTheHill simulation, benchmark, viz and the `koth_tune/` C++/Python tuner
  - `bench/batch/` — batch simulator (HWGW and HGW): the shipped batch pipeline against simulated servers
  - `bench/scratch/` — one-off sims and coding-contract solvers, not wired to any script
- `build/` — Bundlers and watch/sync tooling
  - `build/ram/` — the RAM reporter: bundles the game's calculator, reports per-script/per-module/per-line costs, and packages the editor extension
- `vscode-extension/` — the "Bitburner RAM" extension: a presentation layer over `build/ram` (no RAM logic of its own)
- `docs/` — Markdown documentation, including this guide
- `webui/` — Shared UI kit (`toolUi.css`, `toolUi.js`) linked by every browser tool
- `index.html` — landing page for the local HTML tools
- `ipvgo-engine/` — standalone IPvGO engine (native C++ plus its own Node server and web UI)
- `ideas/discarded/` — Old experiments; not part of the active workflow
- `NetscriptDefinitions.d.ts` — **Complete Bitburner API type definitions (10,000+ lines)**
  - **Always reference this file when using NS functions** to verify signatures, parameters, RAM costs, and return types
  - Contains comprehensive JSDoc documentation for all Netscript API methods

### Module system

- **Netscript import**: Use `import { NS } from "@ns"` for Bitburner API types
- **Local modules**: Prefer the `@/` alias (e.g. `"@/libraries/connect.js"`) or relative `./` paths. Both are valid in source; see [Viteburner import paths](#viteburner-import-paths) below.
- **Path aliases**: `@/*` and `/src/*` in `vite.config.ts` / `tsconfig.json` resolve to `./src/*` for Vite and TypeScript only. They are **not** game paths.
- **Template reference**: the upstream viteburner template's config files were copied to the repo root; there is no vendored copy to keep in sync
- **Import extensions**: Imports use `.js` extensions even when importing from `.ts` files (TypeScript compilation requirement). When editing files referenced in imports with `.js` extensions, check for corresponding `.ts` source files first.

#### Viteburner import paths

This section documents a real failure mode: RAM calculation (and runtime imports) breaking with paths like `"/src/libraries/corporation/farmland.ts" does not exist on server: home`.

**Two different roots**

| Context                  | Root                  | Example                                 |
| ------------------------ | --------------------- | --------------------------------------- |
| Repo / Vite / TypeScript | `src/` folder on disk | `src/libraries/corporation/farmland.ts` |
| Bitburner `home` server  | No `src/` prefix      | `/libraries/corporation/farmland.js`    |

`src/` exists only in the repository. viteburner uploads `src/foo.ts` to `@home:/foo.js` (strips the `src/` prefix and `.ts` → `.js`). Anything still pointing at `/src/...` or `*.ts` in **synced** script text is wrong for the game.

**What the pipeline does**

1. You write imports in source (e.g. `@/libraries/foo.js` or `./foo.js`).
2. Vite transforms modules and often emits absolute paths such as `from "/src/libraries/foo.ts"` (`.ts` extension, `/src/` prefix).
3. On upload, viteburner runs `fixImportPath` ([docs](https://github.com/Tanimodori/viteburner/blob/main/docs/guide/transform.md)), which rewrites **only top-level** `import { } from "..."` declarations to game paths like `"/libraries/foo.js"`.
4. It does **not** rewrite:
   - `export { x } from "..."` (re-exports)
   - `export * from "..."`
   - Dynamic `import("...")`
5. Inline sourcemaps (`sourcemap: "inline"`) end with a `//# sourceMappingURL=data:...` **comment**, which neither
   the game nor its RAM calculator reads — `RamCalculations.ts` parses the script with acorn, and comments are
   skipped. Rewrites in the upload path must not touch that base64 payload; `fixGamePaths` in
   `build/viteburner-hmr-patch.cjs` splits the content on the marker and only rewrites the code part.

**Do not**

- Put `"/src/libraries/..."` in import strings — that is not a path on `home`.
- Re-export (`export { x } from "..."`, `export * from "..."`) from a synced module. **ESLint rejects it**: `no-restricted-syntax` in `eslint.config.mjs` fails on `ExportAllDeclaration` and on a `ExportNamedDeclaration` with a source (type-only re-exports excepted), so it shows as you type and again in `pnpm run lint`. This is a game bug, not a path problem: for an `import` the game calls `getModuleScript`, which resolves the specifier and strips a leading `/`, so `"/libraries/x.js"` finds `libraries/x.js`. For a **re-export it pushes the specifier verbatim** into the module queue (`RamCalculations.ts`, the `ExportNamedDeclaration` visitor) and then does `otherScripts.get("/libraries/x.js")` against a map keyed by bare paths — which always misses. The script then cannot calculate RAM even though the file is on `home`. Write the import and export separately (`import { x } from "./x.js"` + `export { x }`): the import resolves normally and the export needs no lookup.
- Assume renaming a source file fixes game errors without a full resync (`u` in viteburner) — stale `.js` on `home` may still reference old paths.
- Drop the inline sourcemap. `viteburner.sourcemap: "inline"` is what makes a stack trace in the running game resolve to
  `<file>.ts:<line>`; without it DevTools only shows the blob line in the emitted JS.
- Reference `document` or `window` by name in a synced module. `RamCalculations.ts` charges `RamCostConstants.Dom` — **25 GB each**, once per script, for the first identifier with that name it finds anywhere in the module graph, whether or not the code that uses it ever runs. That is a quarter of `home`'s starting RAM, so it matters early in a BitNode. The walker visits **every `Identifier` node**, so the name must not appear as an object key, a property or a local variable either: `{ window: 20 }`, `options.window` and `const window = new FloatingWindow(...)` each cost the full 25 GB, while `eval("window")` costs nothing (it is a string literal) and type positions are erased. Use `domDocument()` from [libraries/domAccess.ts](./../src/libraries/domAccess.ts) for the one object with no free equivalent; everything the UI needs from `window` is a plain global — `requestAnimationFrame`, `cancelAnimationFrame`, `getComputedStyle`, `innerWidth`, `innerHeight`, `addEventListener`, `dispatchEvent` — and React is `globalThis.React` (set in `src/index.tsx`). Name locals and properties for what they are (`floatWindow`, `panel`, `scoreWindow`), never `window`. Audited over the emitted JS of every import graph: **no script pays it**. Re-check with `pnpm run ram --all --entries` — any `dom` row is a regression.

**Do**

- Use `@/` or relative `./` imports with a `.js` extension in TypeScript source.
- Import constants from the defining module (e.g. `OFFICE_FUND_BUFFER` from `farmland.js`) instead of re-exporting through another file. `build/viteburner-hmr-patch.cjs` logs `sync problem <file>: re-exports ...` while uploading one, because nothing downstream can make it work.
- Keep dynamic `import()` relative when possible; the `bitburnerImportPaths` plugin in `vite.config.ts` still normalizes `/src/libraries/` → `/libraries/` and `.ts` → `.js` in emitted code for cases viteburner does not fix.
- After changing `vite.config.ts`, **restart** `pnpm run dev`, then press **`u`** for a full upload.
- If debugging, check synced files on `home` (e.g. `libraries/corporation/office.js`) for leftover `/src/` or `.ts` in import/export strings. Remove a stray `home/src/` folder if created during experiments.

**Repo safeguards** (`vite.config.ts`)

- `bitburnerImportPaths` Vite plugin (post-transform): `/src/libraries/` → `/libraries/`, `.ts` → `.js` in module path strings.
- `viteburner.sourcemap: "inline"` appends a `//# sourceMappingURL=data:...` map to every uploaded script, so a crash
  stack (and a DevTools profile) resolves to `<file>.ts:<line>` instead of a line in the emitted `.js`. The map embeds
  `sourcesContent`, which DevTools needs because the `.ts` files are not on `home`; the game never fetches it, and
  `fixGamePaths`/`findRawReExports` skip the trailing comment so the base64 payload stays intact. On compile the game
  appends its own `//# sourceURL=home/<file>.js`; V8 records the two magic comments independently (the scanner accepts
  them anywhere in the file), so ours still applies. Verified: `batch.ts` `main` and `scriptLogUi.ts`
  `buildViewportShell` map back to their exact TS lines after the upload-path rewrites.

**Example error**

```
Cannot calculate RAM usage of corporation.js. Reason: "/src/libraries/corporation/farmland.ts" does not exist on server: home
```

Typical causes: unrewritten `export { } from "/src/.../farmland.ts"` in uploaded JS, or dynamic `import("/src/.../farmland.ts")`, often after switching to `@/` without the Vite plugin or before removing re-exports.

**When the path is right but the file is still missing**

```
Cannot calculate RAM usage of batch.js. Reason: "/libraries/thresholdSearch.js" does not exist on server: home
```

`/libraries/thresholdSearch.js` is exactly where `src/libraries/thresholdSearch.ts` belongs, so the rewrite is
fine. Two causes, told apart by `cat libraries/thresholdSearch.js` on `home`:

- **The file is there** → something re-exports it (see the `export { } from` rule above). A re-export source is
  never resolved, so the message quotes the specifier as written — leading `/` and all — while an `import` of
  the same path recurses into the file happily. Fix the source; re-uploading cannot help.
- **The file is not there** → the module never reached `home`: a watcher event that never fired, or an upload
  that failed. Press **`u`** in the `pnpm run dev` terminal for a full upload.

### Script entry points

All Bitburner scripts must export a `main` function:

```typescript
import { NS } from "@ns"

export async function main(ns: NS): Promise<void> {
  // Script logic here
}
```

### Key script categories

- **Hacking automation**: `batch.ts`, `autoNuke.ts`, `analyzeTargets.ts`, `libraries/crawl.ts`, `libraries/batchExecution.ts`
- **Visual enhancements**: `glow.ts`, `scanline.ts`, `libraries/floatingWindow.ts` — UI changes via DOM manipulation
- **Contract solvers**: `contractSolver.ts`, `libraries/contractWorker.ts`
- **Utilities**: Connection helpers, server management, dashboards under `src/libraries/`

### File sync

- **viteburner** (`pnpm run dev`) handles compilation and game sync — treat the game connection as always available
- Source lives in `src/`; compiled output goes to `dist/` and is pushed to the game automatically
- Allowed file types in game: `.js`, `.script`, `.txt`

### Documentation sources

Use the right source depending on what you need:

| Source                                                                                | When to use                                                                                                        |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| [`NetscriptDefinitions.d.ts`](NetscriptDefinitions.d.ts)                              | API signatures, JSDoc, RAM costs, return types while writing or editing scripts                                    |
| [Bitburner docs (oddiz fork)](https://bitburner-fork-oddiz.readthedocs.io/en/latest/) | Gameplay mechanics, NS2 rules, migrations, and non-API topics                                                      |
| Cursor **@Docs**                                                                      | Add the ReadTheDocs URL above in **Settings → Features → Docs** for semantic search over the full doc site in chat |
| Local game source (`../bitburner-src`)                                                | Game client internals: UI routing, `Player` methods, infiltration flow, React components                           |

For Netscript API work, prefer `NetscriptDefinitions.d.ts` first — it matches this repo and is faster than fetching individual doc pages.

#### Local Bitburner game source (`../bitburner-src`)

A clone of [bitburner-official/bitburner-src](https://github.com/bitburner-official/bitburner-src) lives next to this repo at `../bitburner-src` (e.g. `c:\Users\domin\dev\bitburner-src`).

- **Branch:** Use **`stable`** when investigating behavior of the Steam/release client. Use `dev` only for unreleased mechanics or when intentionally tracking upstream in development.
- **Agents:** Read files from `../bitburner-src` directly. Do **not** fetch the same files from GitHub when the local clone is present.
- **Scope:** This is the game **client** (React UI, `Player`, `Router`, `Locations`, infiltration minigames). It is **not** a substitute for `NetscriptDefinitions.d.ts` for `ns.*` API work.

Useful paths for infiltration automation in this repo:

| Topic                                       | Path in `../bitburner-src`                                              |
| ------------------------------------------- | ----------------------------------------------------------------------- |
| `Player.initInfiltration`                   | `src/PersonObjects/Player/PlayerObjectGeneralMethods.ts`                |
| `Infiltration.startInfiltration` / `cancel` | `src/Infiltration/Infiltration.ts`                                      |
| Infiltrate Company button                   | `src/Locations/ui/CompanyLocation.tsx`                                  |
| City map navigation                         | `src/Locations/ui/City.tsx`                                             |
| `Locations` map keys                        | `src/Locations/Locations.ts`, `src/Locations/data/LocationsMetadata.ts` |
| `ns.infiltration` API                       | `src/NetscriptFunctions/Infiltration.ts`                                |
| Page routing                                | `src/ui/GameRoot.tsx`, `src/ui/Router.ts`                               |

**`window` globals:** Production builds do **not** expose `Locations` or `Router` on `window`. The dev build only exposes `globalThis.Bitburner` (with `Player`, `Factions`, `Companies`, etc.) when `NODE_ENV === "development"` — see `src/engine.tsx`. Scripts that call `eval("window").Player` or `window.Locations` are relying on hooks that may be absent in release; DOM/React fallbacks exist for that reason.

**Log windows during infiltration:** `Page.Infiltration` (and `Page.BitVerse`, `Page.Recovery`, the Bladeburner cinematic) sets `withSidebar = false`, so the sidebar is _not rendered_, and it is in `hiddenPages`, so `LogBoxManager hidden={hidePopups}` puts `display: none` on every log box. Leaving the page is not an option either: `InfiltrationRoot` cancels the session on unmount (`useEffect(() => cancel, …)` → `clearTimeouts()` → `Player.infiltration = null` → route to City), and the run's payout only exists in `Victory.tsx`'s click handlers. So an infiltration owns the UI for its whole duration — there is no background mode, and a script cannot make the sidebar or terminal reappear. The one thing that _is_ reachable: the `display: none` is a CSS class, so a tail can pin itself with an inline `display: flex` and stay on screen for the whole run (`TableLayout.keepTailVisible`, on by default; it also applies to the BitVerse and recovery screens). That pin is why nothing needs to swap in its own window where the real one was: `createAdaptiveTailLog` (tail ↔ floating `FloatingWindow`) is still in `scriptLogUiAdaptive.ts` / `floatingWindow.ts` but has no callers — scripts render a plain tail. Restarting mid-run used to freeze the game there; that turned out to be two hanging paths rather than the pin — a 0 ms solver poll (`getInfiltrationSolverPollMs` floors at `MIN_SOLVER_POLL_MS`, 0 by default, and backs off to 100 ms only while the key path is unusable) and the document `addEventListener` shim capturing a stale patch from the previous instance and calling itself (`enableTrustedKeyInjection` now captures `EventTarget.prototype`) — so `autoInfiltration` keeps its tail pinned and needs one window instead of two: a **Training** tab (megacorp-vs-gym table, `buildCombatSkillTrainingTable`) and an **Infiltration** tab (`formatInfiltrationViewText`, the lines the old `FloatingWindow` overlay drew, redrawn mid-run every 500 ms through `InfiltrationRunOptions.onTick`). `SHOW_INFILTRATION_DOM_WINDOW = false` keeps that overlay off; `createInfiltrationDomWindow` / `updateInfiltrationDomView` stay for re-enabling it. Every interaction delay in the infiltration path sits at 0 (`INFILTRATION_KEY_DELAY_MS`, `MIN_SOLVER_POLL_MS`, `POLL_MS`, `MODAL_DISMISS_SETTLE_MS`, `NAV_READY_POLL_MS`, the `VICTORY_*` knobs); what remains is the game's own pacing — `CountdownModel` 3×300 ms per level, Slash's 1.5–4.75 s guard, and per-stage timers. `MIN_SOLVER_POLL_MS` is the only delay that runs continuously, so it is the knob to raise (4/8/16 ms) if a 0 ms `setTimeout` chain starves the render loop. Solver failures are logged to the dev console, not the tail: `[infiltration solver] solve failed: <reason>` (per-task reason from `describeInfiltrationSolveFailure`), `cannot solve yet: <reason>` only once the state has been unsolvable for 500 ms, `key path missing` only after 500 ms (React drops the handler for a tick when the stage swaps), `key dispatch did not land` on the third consecutive miss for the same key, and `infiltration UI gone` / `run failed` with the last session — each with a copied `InfiltrationDomState` snapshot, deduplicated per phase because the tick runs at 0 ms. The sentinel's guarding phase is the game's own pacing and is never logged. Reward mode comes from the first script arg: `money|cash|m` always sells, `rep|reputation|r` keeps trading reputation into a joined faction that still has a rep gate and, once none is left, switches the run's work to megacorp company rep (the existing corporate path, `isInfiltrationAugmentUnlockPhase`) while the run sells its reward; no arg keeps the automatic plan. `autoInfiltrationLight` takes the same arg but picks the least-favor joined faction, because augment-level planning is the ~42 GB the light script exists to avoid.

### Development patterns

- Use `eval("document")` and `eval("window")` to access DOM in the game environment
- Import/export works between scripts, but files must be compiled to JavaScript
- Game has RAM costs for script execution — optimize for memory usage
- Scripts can be executed with arguments via `ns.args`

### Testing

- `bench/` holds the benchmarks and simulations; there is no formal test runner — manual testing in the game environment
- Documentation lives in `docs/` (`AGENTS.md` here, with a pointer stub at the repo root)

#### HTML tools index

`index.html` at the repo root is the landing page for every browser tool. **`pnpm run tools` is the
one command that serves them all** — it starts the Vite dev server (`http://localhost:5173/`,
`HTML_TOOLS_PORT` overrides) _and_ the IPvGO backend, and stops both on ctrl-c:

| Tool                         | Path                                          | Notes                                                                                                                     |
| ---------------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Stock trader benchmark       | `bench/stock/stockTraderViz.html`             | imports `stockBenchCore.ts`, module workers                                                                               |
| Darknet solver benches       | `bench/koth/kingOfTheHillViz.html`            | two tabs: KingOfTheHill profiles (`kingOfTheHillCore.ts`) and All solvers (`bench/dnet/allSolversTab.ts`); module workers |
| Darknet exploration baseline | `bench/dnet/crawl.html`                       | seeded cold start through the first labyrinth exit; real coordinator and workers, virtual clock                           |
| Batch simulator              | `bench/batch/batchSimViz.html`                | imports `batchSimCore.ts`, module workers, A/B of both batch shapes x both thread placements                              |
| IPvGO engine bench           | `ipvgo-engine/web/bench.html` (also `/bench`) | `/api` + `/health` proxied to the backend it starts                                                                       |

How the pages stay current while you edit them: every page is served through Vite, so the injected
client reloads the tab when the HTML changes **and when any module it imports changes** — the `.ts`
model, a worker, or `webui/toolUi.js`. There is no per-tool build step in the way: pages import the
TypeScript model directly (`import * as StockBench from "./stockBenchCore.ts"`), Vite resolves the
`@/…` alias and `.js`→`.ts` specifiers, and a worker is
`new Worker(new URL("./xWorker.ts", import.meta.url), { type: "module" })`. `vite.tools.config.mts`
holds the manifest (rollup inputs, the `/api` proxy, the `/bench` alias).

`pnpm run tools:build` writes the same pages as a static site to `dist/tools/` (`tools:preview`
serves it with the backend attached). Nothing is generated per tool any more, and no page is
expected to work from `file://`: ES module imports and module workers need an http origin.

Add a card to `index.html` and, if the page is a new file, an entry to `rollupOptions.input` in
`vite.tools.config.mts`.

`pnpm run server` still runs the IPvGO server alone on port 3010, serving its own copy of
`/bench` — that is the path for using the bench without the tools dev server (and the only one
that exists outside the repo, since it needs the native engine).

**Both dev servers start with the editor.** `.vscode/tasks.json` has two `runOn: folderOpen` tasks,
`tools` (`pnpm run tools`, the page above) and `dev` (`pnpm run dev`, viteburner's file sync — connect
Bitburner's Remote API to port 12525). They are not `isBackground` tasks: a dev server never exits, so
there is nothing to wait for and no problem matcher could call it ready — each keeps its own terminal
(`reveal: silent`, so they do not steal focus) until ctrl-c. The two coexist: `tools` owns 5173 and the
3010 backend, viteburner only listens on 12525.

What actually permits them to run is `"task.allowAutomaticTasks": "on"` in **user** settings
(`%APPDATA%/Code/User/settings.json`, `Preferences: Open User Settings (JSON)`). VS Code declares that
setting `scope: APPLICATION`, so a workspace or folder file cannot set it — putting it in
`bitburner-scripts.code-workspace` or `.vscode/settings.json` is silently ignored. Without it, VS Code
prompts once per workspace and stores `task.hasPromptedForAutomaticTasks.v2`; answering anything but
_Allow_, or dismissing the notification, declines for good and it never asks again. The same choice is
reachable from `Tasks: Manage Automatic Tasks`, which writes that user setting. A running window does
not pick the change up, so reload the window after setting it.

#### Shared UI kit (`webui/`)

All three pages link `webui/toolUi.css` (before their own `<style>`, so a page can override anything) and `webui/toolUi.js`:

- **`toolUi.css`** — the in-game tail look: `#141414` background, monospace 12px, 1px translucent borders, square corners. Carries the tokens (`--text`, `--dim`, `--line`, `--accent`, `--bad`, …), the shell (`header`/`main`/`section h2` with `=== ` prefixes), form controls (`label.field`, 150px inputs, drawn checkboxes, `button.primary`/`.ghost`), tables, `.cards`/`.card` stat cards, `.tabs`/`.tab`, and the text tones (`.pos`/`.neg`, `.dim`, `.hint`, `.err`).
- **`toolUi.js`** — `ToolUi.el`, `ToolUi.store` (guarded localStorage JSON), `ToolUi.numberOf`/`textOf`, `ToolUi.persist(key, scope)` (save/restore/clear every control with an id; opt out with `data-nopersist`), `ToolUi.format`, `ToolUi.setCards`, `ToolUi.setStatus`, `ToolUi.poolFrom(createWorker, size)` (any worker: this is what module workers use) and `ToolUi.pool(source, size)` (workers built from a blob of script text). Both return the same pool object — `.size`, `.map(jobs, onProgress)`, `.terminate()`.
- **Numbers are written out in full with a space every three digits** (`10 000 000`, `+12 502 852.61%`), not with k/m/b/t suffixes — at this game's scales `$1.25q` hides the magnitude. `ToolUi.format.money`/`signedMoney`/`pct`/`signedPct`/`grouped`/`count` all do this; `ToolUi.format.number` is the compact suffix form and is only for width-constrained spots such as chart axis ticks. Seed values are identifiers, so they stay ungrouped.
- **Inputs show grouped numbers too.** A numeric input opts in with `type="text" inputmode="numeric" data-group="1"` (a `type="number"` input cannot hold spaces); a document-level `focusout` handler rewrites it via `ToolUi.groupedInput`. Typing the default back in clears the field instead, so "empty means default" and the grey/white convention still hold. `ToolUi.numberOf` strips the separators.

Conventions both bench pages follow:

- **Defaults are grey, overrides are white.** An input starts empty and shows its default as its grey `placeholder`; `ToolUi.numberOf` reads the typed value or falls back to `data-default`/the placeholder. Nothing else tracks "is this default?".
- **Settings survive reloads.** `ToolUi.persist("toolui.<tool>.v1", document)` on load, and it saves on every `input`/`change`.
- **Seeds come from a deterministic pseudo-random stream, not a range.** `randomSeeds(stream, count)` in `stockBenchCore.ts` (mulberry32) is the single source: the _Seed_ field picks the sequence, _Seeds_ is the count, and a shorter run is a prefix of a longer one. Contiguous `1..n` was the old behaviour and shared market structure across seeds; keep explicit ranges on the CLI (`--seed-range`) where they are asked for by name.
- **Workers are modules loaded from the page's own sources.** A page that needs threads writes `new Worker(new URL("./xWorker.ts", import.meta.url), { type: "module" })`, and the worker imports the same model the page does — one copy of the code on disk. Vite rewrites the URL in dev and bundles it for a build; a plain static server cannot serve it, which is why the pages require `pnpm run tools`. `ToolUi.poolFrom` wraps a set of them into a job pool; `ToolUi.pool(source, size)` remains for anything that still builds a worker from script text. The stock page caps at 12 workers (measured on a 12-thread CPU: 1 worker 960 ms, 6 → 310 ms, 8 → 285 ms, 12 → 335 ms for 25 seeds × 3000 updates, so mid single digits is the sweet spot).
- The shared colours replace the older ad-hoc palettes; the KingOfTheHill plot colours are remapped to the same accent/red/warn tokens.
- Chart series get one hue each, never a positional colour, and the stock page's comparison view is fixed: **tuned** (green `#3ddc84`, the stored genome), **shipped** (blue `#4c9df0`), an **edited config** (cyan `#22d3ee`, drawn only when its results differ from every other line), **hold (filtered)** (yellow `#f2e85c`), **hold (all)** (grey `#808080`), and with **Batcher RAM** set, **shipped + batcher** (orange `#ff9f43`) and **edited + batcher** (violet `#c084fc`), plus with **Batcher schedule** "both" **shipped + batcher (one at a time)** (pink `#f9a8d4`). There is one strategy for both 4S and no-4S; the v4 and v6 reference lines were removed with the code paths behind them (v4 and v5 differed little with 4S, v5 and v6 matched without it). Rules learned the hard way: never give two series the same hue (an early palette had `#43bf43` and `#4f8f4f`, distinguishable only by brightness), and avoid red for a positive-return curve because `.neg` already means loss in the UI. Each line is drawn with a dark 4px casing under a 2px colour stroke so overlapping bands stay readable.
- **The legend is a `<table class="legend">`, one row per series, built as elements (not one innerHTML blob) so each row owns a click handler** that adds its series id to `hiddenSeries` and redraws. Columns are series, seeds, median return, p10, p90 so the numbers line up; a hidden row keeps its place with `tr.off`. The y-axis rescales to the visible series only. `drawChart` clears `#legendBody`, never `#legend` itself: emptying the table deletes the body `renderLegend` fills.

#### Stock market benchmark

Everything lives in `bench/stock/`:

| File                   | Purpose                                                                                                                                                                                                                                       |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stockMarketModel.ts`  | Local port of the game's market (`../bitburner-src` `stable`: `Stock.ts`, `processStockPrices`/`stockMarketCycle`, `BuyingAndSelling.tsx`, `StockMarketHelpers.ts`, `InitStockMetadata.ts`)                                                   |
| `stockBenchCore.ts`    | Shared, environment-free benchmark logic (pure; no CLI/DOM)                                                                                                                                                                                   |
| `influenceModel.ts`    | The batcher next to the trader: company-server specs, `hackSideCapacity` (shipped threshold search on the batch bench's fake NS), `ConcurrentHackSideModel` (lanes) and `HackSideModel` (one at a time), `checkHackSideCycle`                 |
| `stockTuner.ts`        | Genetic search over the strategy config, ported from the ipvgo tuner (`ipvgo-engine/cpp/game/game_cli.cpp`, `runTune`): common random numbers, cached pure fitness, elitism + tournament + uniform crossover, held-back validation, resumable |
| `stockTraderBench.ts`  | CLI front end                                                                                                                                                                                                                                 |
| `stockTraderViz.html`  | GUI front end (imports `stockBenchCore.ts` directly)                                                                                                                                                                                          |
| `stockVizWorker.ts`    | GUI worker (imports the same core)                                                                                                                                                                                                            |
| `stockTraderBench.mjs` | Generated CLI bundle (gitignored; do not edit)                                                                                                                                                                                                |

The model uses a seeded RNG, so a seed fully determines the market. Both front ends run the real strategy from `src/libraries/stock/trader.ts` via a fake `NS`, one `runStockTradingTick` per 6s stock update. There is one strategy; earlier versions were removed once it beat them (history and measurements in [stock-trader.md](./stock-trader.md)).

How the strategy works, in the terms the code uses:

- **Edge** = `(2 * forecast - 1) * volatility`, the expected price move per update. A company needs `entryEdge` to receive money; a position closes when its edge falls to `exitEdge`.
- **Every trade moves the forecast against the trader.** `processTransactionForecastMovement` takes 0.006 off the outlook magnitude (`|forecast - 0.5| * 100`, floor 5) per `shareTxForMovement` shares, buy or sell. With it switched off in the model the same rules return over twice as much, so position size has a real cost that grows with the account. `allocateWithImpact` hands investable cash out in slices to whichever company gains the most expected growth after the slice's own impact, which concentrates a small account, spreads a large one, and lets money a capped company cannot hold flow to the next one. The game does not report `shareTxForMovement`; `SHARES_PER_MOVEMENT` holds the midpoint of each company's range from `InitStockMetadata`, so keep it in sync with `../bitburner-src`.
- **The 75-update cycle is observable with 4S.** A strong forecast cannot cross 50% in an ordinary update, so one that does marks the cycle exactly (`observeCycle`; the self-test checks it against the model). The rotation test uses the updates left until the next cycle as part of its horizon: a swap must earn back `rotationCostFactor` round trips.
- **Never trim.** Only the exit rule and rotation sell; a per-update sell back to target pays the impact twice.
- **Variance drag and idle cash.** `impactedGrowth` subtracts `varianceScale × w² × volatility² / 6` (log-growth drag), which keeps a jumpy, weak-lean company from taking most of the account. When every eligible company is capped, a second allocation pass admits edges ≥ `idleEntryFraction` × entry with outlook ≥ `idleMinOutlook` (10). A company sold by rotation is excluded from that pass for the same update: without that, the pass bought back what rotation had just sold, every update. Low outlook (< ~5–10) is dangerous because the game moves such forecasts ten times faster, so they flip across 50% repeatedly.
- **Without 4S** `getForecast`/`getVolatility` throw, so both are estimated from prices (`estimateEdge`: twice the mean log return; `estimateVolatility`: twice the mean absolute log return) and the same rules run on the no-4S config set (higher `entryEdge`, much higher `rotationCostFactor`). `blindCycle.ts` always finds the 75-update cycle phase from prices (argmin of a per-phase reversal score — the true boundary is the _lowest_ score, not a negative one) and tracks each company's edge sign across cycles; it replaces the moving average once the phase is known (150 updates). Measured 3.58× over the moving average alone. It keeps at most 3000 returns per company, dropping whole cycles. Its state lives in `StockTraderState.blindCycle`; `blindEdges` holds the last result for the dashboard.
- **Hacking influence.** Four files, split so the batcher never pays for the stock API. `libraries/stock/stockServers.ts` is plain data (`STOCK_SERVERS`, `STOCK_VOLATILITY_MID`). `libraries/stock/influence.ts` is the trader side: `planStockInfluence(ns, configs, state)` names a side for **every** company server each update — the held side when held, otherwise the way the forecast leans with a ±3-point hysteresis (kept in `StockTraderState.influenceSides`; without 4S the sign of the estimated edge) — and `publishStockInfluence` writes it to port 31 (`STOCK_INFLUENCE_PORT`) as `{ host: "long" | "short", "#pinned": [hosts], "#flipAt": epochMs, "#vol": {host: volatility}, "#cap": {host: maxShares × price}, "#worth": netWorth }`; a host is `#pinned` once its forecast has stayed ≥ 90% (≤ 10%) for 10 updates (`PIN_CONFIRM_UPDATES`, kept in `StockTraderState.influencePinSince`; a price cap fakes one update of it); `stockTrader.ts` publishes every update with the measured update interval and clears it on exit or liquidation. `libraries/stock/influenceSchedule.ts` is the batcher side: `readStockInfluence`, `influenceCandidates` (nudges per second = `moneyPerSecondPrepped × hackChance / moneyMax` from `findBestTarget`'s analysis) and `InfluenceScheduler` (hold pinned servers, pin the next by volatility × rate, never launch a cycle that lands after `#flipAt`). `libraries/stock/influenceLanes.ts` is the concurrent split, pure: `LaneTracker` (pin progress per server, kept across a market flip — `#flipAt` jumping more than half a cycle — and reset by any other side change) and `allocateLanes` (holds first at `holdEventsPerSecond`, then each next √2 step of RAM to the pin with the most `(volatility × min(cap, netWorth × netWorthCover) / events left) × Δrate / ΔGB`, leftovers tighten the holds). `libraries/stockLanes.ts` runs it in game: one event loop, rate curves from `analyzeServerThresholds` per server and RAM level (cached until the hacking level moves 5%), non-blocking prep waves, cycles launched with `executeBatches(..., { detach: true })` which returns the last pid, and near a flip only cycles that land before it. `batch.ts` stock mode — arg `stock`, automatic when `ScriptHackMoneyGain` is 0 (BitNode 8), `no-stock` to disable — runs the lanes; `stock-sequential` runs `InfluenceScheduler` one server per cycle instead, and only that mode falls back to the most profitable target when the port is empty. `hacking/hack.ts`, `grow.ts` and `grindLoop.ts` peek the port and pass `{ stock: true }` only when it pushes the wanted way (grow for long, hack for short); the check is inlined in each worker on purpose (workers are `scp`'d without their imports, `peek` costs 0 GB) and ignores the `#` keys. **Do not name a local `share`, `run`, `hack`, `grow` or any other `ns` function in these files**: the game's RAM analysis charged `batch.js` 2.4 GB for a variable called `share` and 1 GB for one called `run`. Section 12 of [stock-trader.md](./stock-trader.md) has the measurements.
- **`releverShortAt` (with 4S 0.15, without 0) covers a winning short on the update a cycle is seen** (`toCycle === 75`; always eligible without 4S, where it is off) once `(getSaleGain - shares x price) / getSaleGain` reaches it and the short is still above the entry bar; phase 3 then re-places the cash, often in the same company. A short's value is `shares x (2 x entry - price)` but only `shares x price` of it moves, so a winning short stops compounding; that locked profit averaged 13% of net worth with 4S. Partial covers cannot restore exposure (each covered share frees `2 x entry - price`, a new one costs `price`). With the rotation hurdle raised to 16 alongside (16 alone: +0.005): +0.109 early growth on seeds 7001-7060 (56/60). Section 5 of [stock-trader.md](./stock-trader.md) has the table.
- **Two config sets.** `StockTraderConfigs = { with4S, no4S }`, each a full `StockTraderConfig`; `runStockTradingTick` merges both (`mergeStockTraderConfigs`), runs the 4S purchase from `no4S.buy4sAtNetWorth`, then trades on `hasMarketData(ns) ? with4S : no4S`, so a purchase switches sets in the same update. `NO_4S_ONLY_KEYS` (`historyTicks`, `buy4sAtNetWorth`) are only read from the no-4S set; there are no with-4S-only keys. `DEFAULT_STOCK_TRADER_CONFIGS.no4S` is the with-4S defaults with entry edge 0.005 and rotation 32 (`historyTicks` 120 sits in the shared defaults but only the no-4S set reads it). Script args (`moneyKeep`, shorts) apply to both sets (`bothSets`). Inputs are `StockTraderConfigsInput` (two partials), which is also what `BenchOptions.config` and the sim worker take.
- **The reserve** is the larger of `moneyKeep` (dollars, default 0, the in-game script's first argument) and `reserveFraction` of net worth (default **1%** in both sets, was 10%: cash you can spend on RAM, servers and augmentations while the trader runs. Against 10%, from $250m over 24h on 60 fresh seeds: +0.10 early growth with 4S (57/60), 0% gives +0.12; without 4S, together with entry 0.005 / rotation 32 / history 120, +0.13 (58/60). The new defaults against the old ones on seeds 7001-7060: +0.098 with 4S, +0.119 without). `collectTraderSnapshot` reads edges with `estimateEdges(..., record = false)`: the trading tick already recorded this update's prices, and recording twice halves the no-4S window.
- **Augment money goals count the portfolio.** `liquidatableStockValue(ns)` (`libraries/stock/positions.ts`) sums `getSaleGain` per position — commission and spread already netted, shorts at what covering pays out — and three surfaces use it: `factionWork.ts` measures `autoInfiltration`'s augment money goal against home cash **plus** it, so the script stops grinding cash once selling the portfolio would cover the price; `augmentStats.js`'s planner re-runs `buildAffordablePurchasePlan` with the same total, so its Buying/Goals split matches what `buyAugments` can actually buy; and the run view prints `Funds: <cash> cash + <portfolio> portfolio` (`augmentStats` puts the same split on its summary line). That is honest rather than optimistic because `buyAugments.js` sells the portfolio before it buys. The queue spends the budget in price order at `×1.9` per slot, so the infiltration view also prints `Ahead: <spend> in the N augments before it` — without it the `Price` of a slot-12 target looks affordable next to `Funds` when 297b of the budget has already gone to the 11 augments in front of it. Costs 6.05 GB on each surface that reads it (`getSymbols`/`getPosition`/`getSaleGain`): `autoInfiltration.js` 90.00 → 96.05, `augmentStats.js` 31.60 → 37.65; `autoWorkFactions.js` and `buyAugments.js` pay nothing extra because the RAM tool attributes per reachable function.

Commands and flags:

- `pnpm run test:stock` — bundles `stockTraderBench.ts` (`build/bundleStockTraderBench.cjs`) and runs it. Defaults: `$250m` capital, 14400 updates (24h of game time), seed 1337, BitNode 8 (shorts unlocked).
- `pnpm run test:stock -- --selftest` — verify the port and the strategy: buy/sell/short formulas, commission and spread, share caps, forecast influence, determinism, up-move rate vs. published forecast, P/L identity, open-position cap, cycle tracking (4S and price-only), allocation spill past a share cap, and stock influence (broadcast parsing, scheduler order and flip guard, capacity of a one-host farm, the trader's plan, nudges moving the hidden target).
- `pnpm run tools` — the stock GUI, and every other HTML tool. One command serves all of them from Vite (`http://localhost:5173/`) and starts the IPvGO backend the bench page needs; editing a page or a model source reloads it. The page imports `stockBenchCore.ts` and runs its seeds in module workers. Seeds come from the **Seed** stream and **Seeds** count (`randomSeeds(stream, count)`: reproducible, and a shorter run is a prefix of a longer one); the chart is `aggregateCurves()`: median seed on a log net-worth axis plus a p10–p90 band, so the mean is not distorted by the long right tail of compounding. Every run charts the shipped config, the stored tuned genome and the config being edited (dropped when bit-identical to another line); the status line reports `tuned <ratio> vs shipped`.
- `--capital <k|m|b|t>`, `--ticks <n>`, `--seed <n>`, `--seeds <n>` (seed `n + i * 9973`).
- Config overrides mirror `src/libraries/stock/config.ts`: `--entry-edge`, `--exit-edge`, `--max-positions`, `--max-weight`, `--max-share-fraction`, `--rotation`, `--impact`, `--min-new-weight`, `--slices`, `--reserve`, `--money-keep`, `--min-shares`, `--shorts 0|1`, `--stop-loss`, `--history-ticks`, `--buy-4s-at`. A plain flag sets both sets; prefix it with `4s-` or `no4s-` to set one (`--no4s-entry-edge 0.004`, `--4s-reserve 0`). No-4S-only keys always go to the no-4S set and `--4s-history-ticks` is an error. Grid entries take the same prefixes.
- **`buy4sAtNetWorth` (default $50b) buys the 4S TIX API from inside the tick**, phase 0 of `runStockTradingTick`: it liquidates to raise the cash, purchases, and the rest of that update already trades on real forecasts. `has4SDataTixApi` is cleared only by `prestigeSourceFile`, so the purchase survives augment installs and is paid once per BitNode. Note what an install does to the portfolio: `prestigeAugmentation` resets money to $1,000 and calls `initStockMarket()`, which rebuilds every `Stock` — positions, average prices and open orders all gone, no refund. Cash is reset either way, so buying the API right before an install is free, but selling positions to raise the cash recovers nothing. Measured from a $250m start against never buying: 1.24× over 6000 updates (26/40 seeds) and 3.10× over 10000 (16/16), but **0.76× at a $30b threshold**, because the trigger spends a fixed $25b and $30b leaves only $5b to compound. `--no-4s` still models a player who never buys; `--buy-4s-at <n>` turns the rule on and `--buy-4s-at 0` off. It costs the trader 2.5 GB (`purchase4SMarketDataTixApi`, 35.55 → 38.05 GB). The bench stub implements the purchase (`sim.marketDataSpend`, deducted from cash), and drawdown marks that spend as an asset so a deliberate purchase is not reported as an 80% collapse.
- **`src/libraries/stock/positions.ts` holds the portfolio plumbing** (`hasAnyStockPosition`, `hasStockPositions`, `sell`, `liquidateAllPositions`, `stopStockTrader`, `closeStockPositions`), so `stockTrader.ts` and `buyAugments.ts` share it without either importing the strategy. `run buyAugments.js` sells the portfolio before it buys anything: it kills the trader, sells every long and covers every short, prints the trades and the resulting cash, then runs the purchase plan (which reads `Player.money`, so the cash has to be there by then). `keepstocks` opts out, `dryrun` never touches the market. This matters because `prestigeAugmentation` → `initStockMarket()` destroys positions with no refund **and** resets money to $1,000, so selling only pays off if the cash becomes augmentations first. Costs 10.9 GB of RAM on `buyAugments.js` (41.6 → 52.5): `sellStock`/`sellShort`/`getSymbols`/`getPosition` plus `ps`/`kill`/`getServerNames`.
- **`stopLossPct` (default 0 = off) is the one price-based exit**, applied in phase 1 of `runStockTradingTick` from `getPosition`'s average entry price. It is the same trade a `StopSell`/`StopBuy` order makes — both fill at market on the update the level crosses — so it is a rule rather than an order: no order book to resync after a rotation, no stale order if the script dies, and it works outside BitNode 8. Measured (paired, same seeds): 20% with 4S is return-neutral (0.998×, 0.991–1.005) and improves the single worst seed of 100 from 28.7% to 24.9% drawdown; 10% without 4S is 0.994× (0.972–1.017); a 0.5% stop is destructive (+1,347% vs +5,022%, deeper drawdown, from whipsaw). It never fires at all in the no-4S $250m regime, where the tail is every position falling together rather than one loser. Limit/stop _orders_ are deliberately unused (section 12).
- `--no-4s` models a player without the 4S Market Data TIX API. Measured on seeds 201-300: +2,192% median (9.5% mean drawdown) against +10,086% with 4S on seeds 1-100.
- **The no-4S edge estimate is information-limited, so do not expect a better one to move results much.** Without 4S the market publishes exactly one up/down bit per company per update. A posterior filter on those bits (v6, removed) landed at rms 0.128 × volatility against 0.135 for the shipped cycle-aware estimator and 0.213 for the moving average — near the bound — and a growth-rate recheck at $250m found no difference from the shipped estimator (section 11 of [stock-trader.md](./stock-trader.md)). The lever without 4S is buying 4S sooner, not a better estimate.
- `--hack-ram <size> --hack-level <n> [--hack-schedule lanes|sequential]` (GUI: **Batcher RAM (GB)** / **Batcher hack level** / **Batcher schedule**, whose "both" adds the one-at-a-time line on the same seeds; _Run benchmark_ keeps every line batcher-free and adds the shipped and edited configs with the batcher as their own lines, with cards pairing edited + batcher against edited on the same seeds, while the tuner and grid sweep score with the batcher) runs a model of `batch.ts` next to the trader: `bench/stock/influenceModel.ts` asks the shipped `analyzeServerThresholds` (on the batch bench's fake `NS`, `hacking_money` set to the BitNode's `ScriptHackMoney`) what a cycle on each company server delivers, lets the shipped `allocateLanes` (or, sequential, `InfluenceScheduler`) choose, fixes the side at launch and lands the nudges over the cycle's landing window. Every lane size is its own threshold search, so the model sees the same curve the game does. The CLI also runs the same seeds without it and prints the paired difference. `--hack-capacity` prints the per-server table and runs one real batch cycle per server on `BatchSim` (`checkHackSideCycle`; `SimStats.hackShare`/`growShare` count money moved ÷ max money) to check the prediction. `--hack-cores`, `--hack-money-mult` (default 0.3 in BitNode 8, else 1). The hacking level is constant per run and server stats are range midpoints (`COMPANY_SERVERS`). `--influence <n>` is the older abstract option: `n` events per update on each held company's server.
- `--compare` also runs the shipped defaults on the same seeds and prints the difference plus a **paired** ratio (net worth per seed: geometric mean, 95% interval, seeds won). Pairing removes most of the seed-to-seed noise, so 20–25 seeds is enough to see a real difference.
- `--seed-stream <n>` draws the seeds from deterministic pseudo-random stream `n` instead of the fixed 9,973 stride: same stream and count always give the same seeds, and a shorter run is a prefix of a longer one, so raising the count only adds markets. This is what the GUI does (its **Seed** field is the stream, **Seeds** the count), so any GUI run can be reproduced exactly with `--seed-stream <seed> --seeds <count>`.
- `--seed-range <a-b>` runs exactly seeds `a..b` inclusive (`--seed-range 1-100`), which is the reproducible way to get aggregate numbers; `--seed`/`--seeds` keep the 9,973-spaced behaviour. 100 seeds x 3000 updates takes ~5s.
- The aggregate report includes `capital ... % of net worth in positions`. Below ~60% the share caps bind and the market, not the rules, limits the run (at $1t only ~40% can be placed above the entry edge). 3000 updates is the horizon for judging strategy changes; a single seed at long horizons can suggest the opposite verdict.
- `--grid entry-edge=0.002,0.0025,0.003 --grid max-positions=3,8 --seeds 5` ranks every combination by mean return.
- `--headroom` prints the ideal-frictionless ceiling (four equal slots, and one slot at full weight) next to the run and how much of it the run captured, plus how many swaps tracking that ideal would need.
- `--baseline none|filtered|all` adds a buy-and-hold reference, measured on every seed like the strategy (one seed's hold is noise against a multi-seed mean); `--json` emits it as `baselines.holdFiltered.{aggregate,runs}`.
- **Capital decides a small-account run.** The commission is a fixed $100k per transaction, so it only becomes cheap as the account grows. `warnFeeShare()` prints a warning once commission passes 25% of the starting capital.
- **The score is early growth, not final net worth.** `BenchResult.earlyGrowth` is log growth per 1000 updates until net worth first reaches `EARLY_GROWTH_TARGET` ($1t, `stockBenchCore.ts`), or over the whole run if it never does. The tuner's fitness (`scoreGenome`, `pairedGain`), the paired verdict (`pairResults().growthDiff`), the GUI cards and the grid ranking all use it; final net worth is still reported beside it. The reason: at the 24-hour default horizon every strategy ends on the same share-cap ceiling (a few $t), so the final ratio reads ~1× even when one config climbs clearly faster (1% reserve: +0.116, 12/12 seeds, against 0.88× final).
- `--tune` runs the genetic search instead of one config: it trains on the seeds from `--seed-range`/`--seed-stream`/`--seeds` (a contiguous block of 16 when fewer than 4 were asked for), then re-measures the winner against the shipped defaults on 3x as many held-back seeds. It tunes both sets in one go, each with its own fitness: the with-4S set first (`marketData: true`), then the no-4S set on runs without 4S with the tuned with-4S set in place (a run that buys 4S trades on it). Genes (`stockGeneSpecs(mode)`): entry/exit edge, rotation hurdle, max positions, max weight, max share fraction, impact scale, cash reserve, shorts, short re-lever threshold; the no-4S search widens entry edge (0.001-0.01) and rotation (8-256) and adds `historyTicks` (5-240). Re-measure a tuned result outside the search before shipping it: a 12x12 run's with-4S gain was all reserve (the other genes measured slightly negative on fresh seeds), and only the no-4S entry/rotation/history genes survived. Every gene is a `StockTraderConfig` field. `--population <n>` (default 6), `--generations <n>` (default 6), `--tune-seed <n>`. Fitness is mean early growth; the `vs default` column is the paired per-seed difference, which is the number to trust.
- **What a tuning score may hold is multiplied by every genome ever tried.** The cache keeps one score per genome for the whole run — that is what makes the `reused` counts and resuming work — so `scoreGenome()` deliberately keeps scalars only and blanks `equityCurve` and `perSymbol`. Retaining the raw `BenchResult`s cost 680 KB per genome at 3000 updates and 7.9 MB at 40 000 (one number per update per seed), i.e. 158 MB for 240 genomes and several GB for a 100-seed x 20-generation x 12-population search, which killed the browser tab. After the fix it is 13–14 KB per genome at either horizon. Curves are re-measured only for an improving incumbent (the one line the chart draws), and GUI workers receive `lite: true` so training jobs never post curves back at all. Apply the same rule to any new per-genome state.
- **The in-game Chart tab is a Web Worker, not an inline loop.** `src/libraries/stock/simWorker.entry.ts` is bundled by `build/bundleStockSimWorker.cjs` into the gitignored `src/libraries/stock/simWorker.js`, which `simBridge.ts` reads as text (`ns.read`, 0 GB) and runs from a blob URL — the same mechanism as `dnet/solvers/solverBridge.ts`. That matters because Bitburner runs a script's synchronous code on the **main thread**: a 100-seed Monte Carlo inline would stutter the game and delay the trader's own ticks. `vite.config.mts` rebundles it on any change under `src/libraries/stock/` and serves the in-memory bundle for that path, so the game always gets the fresh worker.
- **The backdrop uses the same model as the benchmark.** `marketModel.ts` lives in `src/libraries/stock/` (bench re-exports it from `bench/stock/stockMarketModel.ts`) and `randomSeeds` moved there with it, so the worker and `bench/stock/stockBenchCore.ts` cannot drift. Verified by parity: one seed, same config, the worker's final net worth equals `runTraderScenario`'s to the last cent. Cost measured at 100 seeds: ~2.5 s for 250 updates, ~8.6 s for 1000, which is why the horizon doubles only up to `BACKDROP_MAX_TICKS` (4000, ~34 s).
- The GUI stores the config form in the shared `ToolUi.persist` snapshot and the tuning result in `toolui.stockBench.tuned.v3` (`{ with4S, no4S }`, each `{ genome, earlyGrowth, generation, generations, validation }`, plus `config: { with4S, no4S }` it was measured against; either set may be missing after a stopped search). The form snapshot is `toolui.stockBench.v2`: inputs are `cfg_<mode>_<key>` and `shorts_<mode>`, and money keep is a market field. Both keys moved when the config split into two sets, so single-set results and forms are ignored. Results render per mode into `cards_<mode>`, `chart_<mode>`, `legend_<mode>`, `symbols_<mode>` (left `no4S`, right `with4S`); hidden legend series are shared by both charts. The grid sweeps one set (`gridMode`) on that set's market. Programmatic writers (apply-best, grid row click) must call `form.save()`, because setting `.value` fires no `input` event.
- **Export** / **Import file...** move that result as one file (`stock-tune-<date>-<hh>-<mm>.json`). `sanitizeTuningEntry()` rebuilds it from allowed fields only, clamping each set's genes to `stockGeneSpecs(mode)`'s ranges and counting anything it drops; a file without a usable genome, or a single-set file (top-level `genome`), is refused and the store is left alone.
- Edits to `src/libraries/stock/*` take effect on the next run because the bundle is rebuilt first.
- **`moneyKeep` comes from the form for every comparison line.** It is an account policy, not a gene, so the shipped and tuned lines use the form's value too. A line with zero trades is labelled `(no trades)` in the legend and explained in the status bar, so a silent run cannot be mistaken for a flat result.
- To benchmark a different strategy, import `runScenario`/`createNsStub`, or point `build/bundleStockTraderBench.cjs` at a new entry file.
- Keep the model in sync with `../bitburner-src` when the game's stock internals change; the self-test catches formula drift, not missing mechanics.

#### KingOfTheHill benchmark

`bench/koth/` holds the simulation (`kingOfTheHillSim.mjs`), the parallel benchmark (`kingOfTheHillBench.mjs`), the browser viz, and `koth_tune/` (C++ tuner plus Python harness). `kingOfTheHillCore.ts` is the shared core; the browser pages import it directly (Vite, via `pnpm run tools`), while the Node entry points import the esbuild output from `build/bundleKingOfTheHill*.cjs`, so edit the `.ts` and re-run `pnpm run test:koth:bundle` (or `test:koth:bench`) before running a CLI benchmark.

**Left-tail hunt** (`leftTailHunt.ts` + `tailInversion.ts`, runs before the ladder). One reading in the far left tail of the hill cluster is enough to compute the password, so the solver's job is now "land a probe there", not "climb to the peak". At difficulty 60 that took the mean from 5.57 to 2.93 guesses and the worst case in 100 000 from 29 to 4 (table below). It rests on three facts about the game (`../bitburner-src/src/DarkNet/effects/authentication.ts`, `src/Casino/RNG.ts`):

- _Any number is a valid probe._ `getKingOfTheHillAltitude` does `Number(attemptedPassword)` and nothing else — no length or range check — so a guess below the numeric range, or below zero, gets an altitude like any other. The left tail is therefore always reachable, also when it starts below the range's lower end (the clean part of it does in ~19% of layouts).
- _The tails carry distance, and zero means far._ A Gaussian of width `w` is a normal double out to ~26.6 w and underflows to exactly `0` at ~27.3 w. A tail reading `a` gives the distance to the edge hill as `w * sqrt(ln(h / a))`, and a zero says no hill is within 27 w — so zero / non-zero alone brackets the cluster.
- _The WHRNG is not random in the password._ It is seeded with `(password / 1000) % 30000` and the seed is never rounded, so draw `n` is `frac(seed * C_n)` with `C_n = 171^n/30269 + 172^n/30307 + 170^n/30323`. The first draws are smooth sawtooths of the password: `r1` (how many hills lie left of the peak, `kL`) has period ~59 063 passwords, `r2` (offset of hill 0, the leftmost) ~345.4, `r3` (height of hill 0) ~2.02. From draw 4 on, float rounding is amplified by 171 per step and the draws are a hash of the password — which is why only the _left_ tail (hill 0) can be inverted and the right tail (hill 8) cannot.

The inversion (`invertLeftTail`): far left of the cluster the altitude is hill 0 alone, `a = h0(p) * exp(-((x - c0(p)) / w)^2)` with `c0 = p - 3w kL (0.9 + 0.2 r2)` and `h0 = 10000 - 2600 kL (0.95 + 0.1 r3)` — one equation in the one unknown `p`. On each tooth of `r2` the hill offset sweeps its whole 0.6 kL w range while `p` moves 345, so only a short run of integers per tooth can satisfy it; each is tested against the height `r3` gives it, and the few dozen survivors go to the exact generator (`reproducesReadings`). `r1` restricts every rank hypothesis to its 1/7 slice of each `r1` period. Passes, cheapest first:

- `light` — ranks whose height band keeps one sign (k = 1-3 for a positive reading, 5-7 for a negative one): ~0.2-0.5 M tooth/candidate tests, 3-7 ms. Solves 82% of the readings it is given.
- `heavy` — rank 4, whose band `-920..120` straddles zero: `ln|h|` makes the distance band ten times wider (dozens of candidates per tooth). Candidates two passwords apart differ in `r3` by only -0.0098, so each parity is a slow height ramp that is bracketed before testing. ~20-50 ms, needed for ~14% of solves.
- `overlap` (`invertLeftTailOverlap`) — hill offsets are `rank * 3w * (0.9..1.1)`, so the jitter grows with the rank and from rank 5 on hills 0 and 1 can sit within a width of each other (from rank 6 on hill 1 can even be the leftmost). The tail is then a two-hill sum; hill 1's draws (`r4`, `r5`) are still closed-form to ~4e-7 / ~1e-4 when computed from the game's own float seed (`draw`) — from `p % 3e7` they are off by ~4e-5 / ~7e-3, because the seed's division by 1000 is rounded and each draw amplifies that by 171 — which is enough to shortlist. ~1% of solves, 0.1-0.3 s.
- `sliver` — rank 4 with `|h| < 0.5` (one layout in ~7000), down to 1e-6, using the exact RNG recurrence for `r3`.

A tail that no pass can read (the next hill still leaking in at a shallow depth) is probed once more 10 w deeper, where the leak is `exp(-2 D gap / w^2)` smaller.

The probing policy (`huntLeftTail`) tracks the set of positions the leftmost hill can still have and puts the 21 w "clean" window (hill 0 between 5.5 w and 26.4 w right of the probe) over as much of it as possible. Outcomes: _zero_ removes 76 w around the probe; _tail, inverted_ is solved (next guess is the password); _tail, not inverted_ is the right tail, which pins hill 0 to a 5 w zone one probe further left — or a left tail the light pass skips, retried with the heavy passes once a zero has ruled the right-tail reading out; _anything larger_ means the probe is inside the cluster. The typical solve is `probe, password` (23%), `probe, probe, password` (61%) or one probe more (16%). `huntFirstWindowFraction` / `huntPreferLeft` in the tuning are its two knobs (0.75 / rightmost came out of a sweep; 0.5 / leftmost costs 0.14 guesses), and `leftTailHunt: 0` turns the hunt off and runs the ladder alone.

What to know when touching it:

- **Single-hill difficulties (d ≤ 7) run the ladder, and there every reading is invertible.** `hills = 1` leaves the hunt nothing to hide behind, and the one hill _is_ the peak everywhere (the game's near-zone override returns the same function), so the near-peak candidate check's `x ± w√ln(10000/a)` arithmetic is valid for a reading taken anywhere. It used to discard candidates from readings outside the 3% near zone — right with sidelobes, wrong here. Letting them through took d7 from mean 3.40 / max 7 (8 of the 900 passwords) to 2.78 / max 4, and d1-6 from 2.94 / max 3 to 2.43 / max 3. The C++ mirror carries the same rule (`enableNearPeak(hc)` in `koth_solver.cpp`), so `koth_bench` still matches the TS solver to the last guess.
- **The benchmark used to draw passwords one digit too short.** The game passes `min(1 + difficulty/6, 10)` to `getPassword`, whose digit loop is `for (i = 0; i < length; i++)`, so a fractional length runs one extra time: difficulty 7 makes three digits, not two. `buildAssignment` (`kingOfTheHillCore.ts` and `koth_game.cpp`) used `floor`, which put `w` a decade low on every difficulty not divisible by 6 — i.e. five out of six — and hid the whole d7 tail (a 2-digit password has `w = 2`, a 3-digit one `w = 11`). Fixed to `ceil`; d54 and d60 are unchanged (integer lengths), the rest moved by ≤ 0.06 guesses. Both benches now agree: `koth_bench --diff-min 7 --diff-max 7 --count 900` and `kingOfTheHillBench.mjs` with the same seed both report 2.75 / max 4.

- **Compute, not guesses, is now the cost.** A solve is ~7 ms of arithmetic (was ~0.1 ms). In the game that is nothing next to one authentication; in the bench it is the whole runtime, so `kingOfTheHillBench.mjs` now splits a difficulty into 2000-assignment slices across all cores (100 000 at difficulty 60: ~4 minutes on a 20-thread laptop, ~12 minutes single-threaded) and the viz uses up to 16 workers instead of 4. The game replays the solver for every guess, so inversion results are memoised per reading (`inversionMemo`).
- **The fallback is the old solver, unchanged.** When the hunt gives up it returns `false` and the ladder runs from scratch; hunt probes are kept as evidence for the near-peak check but hidden from the ladder's samples and best point. At difficulty 60 that happened in none of 260 000 assignments over three seeds (the one case an earlier build missed, an `r5` that wrapped in the overlap shortlist, is fixed). `withNearPeakCheck` wraps both stages, so a hunt probe that lands in the near zone is still solved on the spot.
- **`RELATIVE_TOLERANCE` in `hillModel.ts` is 1e-14, not 1e-12.** The port reproduces the game bit for bit (275 000 random readings at tolerance 0, none missed). At 1e-12, about one reading in 12 000 has a derived near-peak distance within 4e-5 of an integer and both of its candidates "confirm" themselves — two wasted guesses.
- **Probes outside the numeric range** go through `probe(x, true)` (`free`) on the session; plain `probe(x)` still clamps, so the ladder is unaffected. The viz widens a chart to the probes it has to show and shades the numeric range.
- **The C++ tuner mirrors the ladder only.** `koth_tune` / `koth_bench` have no hunt, so their numbers are the `leftTailHunt: 0` numbers (5.57 at difficulty 60) and no longer the shipped ones. The ladder's 37 genes now only matter for the fallback.
- It applies from 3 hills up (difficulty 8+) and for every password length, including the 1-3 digit passwords the generator produces by stripping leading zeros.

**Near-peak check** (`withNearPeakCheck` in `src/dnet/solvers/kingOfTheHill/ladderSnipeSolver.ts`). Within 3% of the password the game returns the main hill alone, so one reading `(x, alt)` taken there puts the password at `x + d` or `x - d` with `d = width * sqrt(ln(10000 / alt))`, whatever the altitude. Both candidates reproduce that reading by construction, so the choice between them comes from the other readings: `hillModel.ts` is a bit-exact port of the game's generator (WHRNG seeded with the password, 9 hills at `p + r*3w*(0.9..1.1)` with heights `10000 - r*2600*(0.95..1.05)`), and a candidate that does not reproduce _every_ reading already taken is not the password. That replaces the wrong-side guess (worth ~0.43 guesses per solve) and also rejects candidates derived from a reading outside the true zone. The tolerance is `1e-12` relative on purpose: a candidate derived from one reading agrees with it to ~1e-8 because `d` is rounded to an integer, and re-deriving the _true_ password reproduces each reading bit for bit. Candidate guesses count as guesses but are hidden from the ladder and do not move its best point. It needs the full-precision altitude from the response `data`; with only the five-decimal message it practically never fires. The C++ tuner (`koth_tune/src/koth_solver.cpp`) mirrors all of this (`ProbeSession::tryNearPeak`), so `koth_bench` and the shipped solver agree.

**Two other changes the same round.** The pair inversion already gives the hill's centre _and_ its height (`h = a * exp(dx^2 / w^2)`), so the centre probe is skipped whenever that height lands on the generator's height ladder (`onHeightLadder`, with `|a| >= 1000` and the centre within `0.7w` of the anchor) — one guess less per hop. And the direction test is merged into the jump: the landing is verified by the rank it reads (`round((10000 - a) / 2600)`), so a hop that does not move closer to the peak is flipped instead of climbing on from a tail reading. `pinpoint` no longer scans adjacent integers on a side hill, and after the ladder the generic pipeline restarts from the best positive reading it saw rather than from the coarse anchor.

Measured at difficulty 60 (the first row is the viz default seed, `Tests` = 100 000):

| Seed / count                    |                                                    Mean guesses |                         p95 |                           p99 |                                     Worst |                               15+ |                           20+ |
| ------------------------------- | --------------------------------------------------------------: | --------------------------: | ----------------------------: | ----------------------------------------: | --------------------------------: | ----------------------------: |
| 1265595496 / 100 000            | 7.194 -> 6.441 -> 5.659 -> 5.636 -> 5.607 -> 5.568 -> **2.926** | 16 -> 11 -> 9 -> 9 -> **4** | 16 -> 13 -> 12 -> 11 -> **4** | 54 -> 31 -> 32 -> 32 -> 30 -> 29 -> **4** | 578 -> 537 -> 389 -> 217 -> **0** | 76 -> 66 -> 16 -> 11 -> **0** |
| 4242 / 100 000                  |          6.459 -> 5.675 -> 5.650 -> 5.623 -> 5.574 -> **2.925** |       11 -> 9 -> 9 -> **4** |       13 -> 12 -> 12 -> **4** |       47 -> 38 -> 38 -> 35 -> 32 -> **4** | 627 -> 557 -> 443 -> 240 -> **0** | 89 -> 76 -> 18 -> 20 -> **0** |
| 789123 / 100 000 (hunt: 60 000) |                                     5.611 -> 5.574 -> **2.928** |                  9 -> **4** |                   12 -> **4** |                         31 -> 38 -> **4** |               436 -> 229 -> **0** |             11 -> 14 -> **0** |

The last value in every cell is with the left-tail hunt; everything before it is the ladder alone, which is still what runs with `leftTailHunt: 0`. With the hunt the histogram is three bars — 2 guesses 23%, 3 guesses 61%, 4 guesses 16% — and over difficulties 1-60 (seed 4242, 2000 each) every difficulty averages 2.43-2.93 with no assignment above 4 guesses (2-digit passwords, d1-6, stay at 3); the mean over all difficulties is 2.82. The paragraphs below describe the ladder and now apply to the fallback only.

Over difficulties 1-60 (seed 4242, 20 000 each) the mean fell from 5.1634 to 5.1560 (-0.14%) with no difficulty group worse, and the `15+` count fell in every group above d16 (d16-17: 24 -> 0, d18-23: 5 -> 3, d54-60: 60 -> 37). The single worst case moved down sharply where the ladder now enters on a better anchor (d16-17: 35 -> 12, d18-23: 42 -> 15) and mildly down at d54-60 (32 -> 28), but up at d42-53 (33 -> 39, 35 -> 41). Read maxima carefully: 2000 assignments per difficulty is enough for a mean and not for a maximum — the earlier 2000-run rows for exactly these groups (which had d36-47 _worse_ by 0.2% and a worst case of 18 at d42-47) were sampling noise, since a 1-in-2000 worst case is one assignment. `--count 20000` is the smallest useful sample for a worst-case claim. Most of the remaining spread is reaching the near zone: a one-hop solve is coarse probe + pair probe + jump + near-peak guess (4-5 guesses), and the histogram now peaks there (58 900 of 100 000 at 5). Where the ladder samples is still the open question, not how it refines.

**Why small peaks are the hard ones** (the worst 24 of 100 000 sit at 10-40% of the range, none above 60%). The near zone is `|x-p| < 0.03p`, i.e. 0.3w wide at `p = 1e9` and 3w at `p = 1e10`, while a jump lands within ~0.3k widths of the peak. For a small password the zone is therefore _narrower than the localisation error_, so the solve cannot end on a jump landing and has to refine — and every refinement outside the zone works on a reading that its neighbours have contaminated (15-25% at 1-1.5 widths), which biases a two-point inversion by up to half a width, i.e. by the whole zone. What is left is a comparison-based climb, which is immune to the contamination but costs 2-3x the probes; measured, it takes the single worst case from 32 to 29 guesses while putting ~0.07 on the mean, so it is not in the shipped path. Attempts that all measured worse: climbing on a strong anchor, climbing in place of the `!trusted` half-step, bailing out of the ladder when a centre is untrusted, deriving the centre of a tail-anchored pair without probing it (the inversion is right but the derived height is a fiction that lands on the ladder by luck), offering near-peak candidates from readings outside the zone (the rounded `d` is only right where the reading is pure), and refining instead of jumping between the rank-1 band and `MAIN_TH`.

The constants live in `TUNED_LADDER_SNIPE_DIFF60` (`src/dnet/solvers/kingOfTheHill/tuning.ts`) and `bench/koth/koth_tune/ladder_snipe.diff60.best.json` is kept as a mirror of it, so `koth_bench --variants ladder_snipe_tuned` reports the ladder's numbers (5.57 at difficulty 60, matching the TS path with `leftTailHunt: 0` to the last guess; the C++ side has no hunt). A quick way to try a ladder constant: pass `tuning` overrides together with `leftTailHunt: 0` to `runSolver` in a scratch script (about 2 s per 100 000 assignments) — without the `0` the hunt solves the assignment before the ladder ever runs and every constant looks neutral. `kingOfTheHillBench.mjs --count 100000 --diff-min 60 --diff-max 60` measures the shipped solver, hunt included (about 4 minutes).

**What is tunable and what is not.** The 34 genes are the solver's heuristics only; everything the generator fixes stays a literal (`10000` peak height, `2600` rung, `3w` hill spacing, the `0.03` near zone, `MAIN_TH`, `STEP_W`). For `MAIN_TH` that is deliberate: legal heights are `10000 - k*2600*v`, so every value between the k=1 band (7530) and 10000 behaves identically. The promoted constants, and what they do:

- `scanPitchScale` multiplies the coarse-grid pitch `(hills-1) * 3w * 0.9 * 0.98`. Because the grid size is `ceil(span / pitch)`, this gene really selects _how many_ points the scan takes (6 at difficulty 60 for `1.0`, 5 for `>= 1.09`) — it is the single most valuable new gene: reverting it to 1.0 costs 0.04 guesses and a third of the tail.
- `crestPairOffsetW` / `crestRerunScale` / `crestRerunMargin`: the pair offset `crest()` inverts on (it used to be hardcoded `0.5w`, unlike the `pairProbeOffsetW` the ladder uses), the offset of its confirmation pair, and how much the move must clear to earn it.
- `pinpointPairOffsetCapW` / `pinpointOffsetShrink`: the offset cap after a successful pinpoint inversion and the divisor used when an inversion does not move the centre.
- `walkMaxHops` / `walkImproveEps`: the hop budget of the generic walk and the altitude gain that counts as progress.
- `backstopStepW` / `backstopFinalRadius`: the pitch and final integer radius of the last-resort sweep.
- `pairMaxDistW` / `pairMinReading`: the gates on accepting a _derived_ height instead of probing the inverted centre (`0.7w` and `|a| >= 1000`).

**Tuning with `koth_tune`.** The search anneals instead of jumping the whole range forever:

- `--sigma0` / `--sigma-min` / `--anneal N`: the per-gene mutation step starts at `sigma0` of each gene's range and decays by 1/e every `anneal` generations, never below `sigma-min`. A fixed 0.12 (the old behaviour) can find a basin but never settle in it.
- `--load PATH` now seeds the whole population with mutations of the loaded genome (`--no-seed-around` restores uniform random genomes). Thirty-four dimensions of uniform noise are hopeless, so starting from the shipped file is what makes a short run useful.
- `--refine N` / `--refine-sigma`: after the GA, a coordinate-wise pattern search over the best genome, both directions per gene, step halved each round. This is the fine-tuning the GA cannot do. It is also the cheapest useful run: `--generations 0 --refine N` skips the GA entirely and just walks the genome downhill, which is how the current values were found (the GA round before them got 5.607; the pattern search over the enlarged genome got 5.568).
- `--tail-penalty F`: fitness gains `F * sum(max(0, guesses - 12))`, so the expensive assignments count. With `--max-penalty 20 --tail-penalty 2` the run that produced the shipped genome took `20+` guess assignments from 66 to 16 and `15+` from 537 to 389 on the default seed, while also improving the mean (5.636 -> 5.607) and the worst case (32 -> 30).
- `--cap 60` makes a pattern-search round finish in minutes instead of half an hour: the fitness only counts `cap` guesses for an unsolved assignment, and a candidate genome that falls apart otherwise burns the native 5000-probe limit on every assignment. The shipped path never needs more than 38 guesses, so the cap costs nothing this far above it.

Gene ranges are part of the contract: loading a JSON clamps every value to its `GeneSpec`, so a value outside the range silently comes back different (`farTailAnchorMaxAbs: 1000` used to load as 400 and made `koth_bench` disagree with the TS solver by 0.04 guesses). Widen the spec when a measurement moves outside it — and look at the winning genome for values sitting on an edge, because that means the range, not the gene, was the limit. `logResidualMaxDistW` came out at its floor of `1.0`; lowering it by hand (sweeping 0.6-0.9 at 100 000 assignments on two seeds) gave another 0.006 guesses and the range now starts at 0.4.

**The bench must take the game's probes.** The bench runs the solver straight through (`createAuthProbeSession`); the game replays it from the stored samples for every guess (`solverModule.ts` -> `runUntilNextProbe` -> `createReplayProbeSession`). Until this change the two disagreed on 928 of 10 000 assignments and the game averaged 7.95 guesses where the bench reported 7.20. Two causes, both fixed: the replay session started from the best of all stored samples and let the ladder read samples it had not asked for yet, and `crest` wrapped its probes in a `try/catch` that swallowed the `STOP_PROBE` signal the replay session throws to request a probe. Keep both rules: nothing between the solver and the session may catch `STOP_PROBE`, and the solver reads samples only through the session it is given. `pnpm run test:koth -- --parity --count 10000` compares the two paths probe by probe and exits non-zero on any difference.

The game itself runs `src/dnet/solvers/solverWorker.js`, a gitignored bundle that `pnpm run dev` builds at start-up (`pnpm run bundle:solver-worker` rebuilds it alone), so a solver edit reaches the game only after one of those.

#### Darknet solver benchmark

**Command deadline extensions.** The GUI counts coordinator-granted `timeout_extend` events, not worker estimates. Repeated grants increment the event count but remain one command. Time after the first grant ends when the coordinator completes, abandons, replaces or times out the command, or is clipped at the observation cutoff. Concurrent waits add worker-seconds; they are not necessarily lost crawl time. Hard command timeouts are counted separately from solver exhaustion and whole-run timeouts.

**Worker synchronization.** Both the game and benchmark consume one explicit worker request per assignment. Replies and deadline estimates must match the outstanding command ID. Neither a result nor an overdue timer grants permission to dispatch. A live overdue worker retains its assignment until a matching result or worker loss; there is no automatic restart of a hung live worker.

**Post-P3 migration experiment.** The delay sweep runs the same seeds with the extra fallback off and at 0–6 simulated seconds. Neither production nor the quick benchmark enables it by default. Extra migrations run after all ordinary assignments including P3. Eligible workers have requested work and do not need a fresh probe. The timer starts on availability, survives probes, and resets on any other assignment, including migration. Ordinary migrations are unchanged. Compare three opt-in rules:

- `depth`: deepest eligible worker, shallowest movable shallower neighbor; one extra assignment at a time.
- `focus`: one extra assignment, preferring the reachable, non-stationary, non-stasis-linked target with the most previously successful contributions, then the deepest target. The count is a per-run hostname heuristic, not the game's exact charge.
- `team`: same target selection, but up to three extra workers may contribute concurrently to the same target. This cap is a scheduler choice, not a game rule.

The sweep distinguishes extra commands sent, successful charge contributions, and actual target position changes during a successful contribution. Ambient moves during the six-second wait do not count. In the first 25-seed sweep all 200 crawls solved; no extra contribution directly moved a target at any delay. Paired exit times can still change because workers are busy and successful contributions award charisma XP.

**Idle neighbors during ordinary puzzles.** The GUI groups non-labyrinth auth commands by the target's model at command read. Overlap is measured only while the same target still exists and at least one other neighboring worker is blocked on its command port. Multiple neighbors count once; simultaneous commands accrue time separately. The metric includes waiting for puzzle feedback, not just the game's authentication delay. It measures worker availability, not independent guesses, spare capacity guaranteed to remain available, or recoverable crawl time.

Stale reads and replies count actual port operations associated with an assignment the coordinator no longer tracks, whether or not a reply is subsequently rejected. They are not just commands with a recorded timeout. Availability delay measures command-port wait to dispatch, for waits followed by a dispatch; already-queued work and waits still open at exit are not observations. Compare solve counts before timings and use the same seeds across policies.

Retired synchronization experiment, seeds 1–100, charisma 500, `normal-v2`, game `1da7316ffd9d` (100 solves per arm):

| Arm                   | Mean exit (s) | Median (s) | p95 (s) | Hard command timeouts | Stale reads / results | Faster / slower / tied vs control |
| --------------------- | ------------: | ---------: | ------: | --------------------: | --------------------: | --------------------------------: |
| Control               |       163.926 |    149.975 | 263.210 |                   922 |           3994 / 5972 |                       0 / 0 / 100 |
| Ready before P3       |       163.900 |    142.965 | 346.300 |                     6 |           4147 / 5162 |                      51 / 36 / 13 |
| Command IDs           |       164.866 |    148.725 | 267.790 |                   920 |           1786 / 3168 |                      22 / 45 / 33 |
| Worker requests + IDs |       159.014 |    144.190 | 302.450 |                     0 |                 0 / 0 |                       56 / 36 / 8 |

The 500-seed holdout (101–600) confirmed the promotion: pull solved every seed with zero stale reads, stale results or command timeouts, mean 159.131 s and p95 259.170 s versus the old control's 172.270 s and 278.370 s. Historical journals remain inspectable; the alternative policies are no longer runnable.

**Recorded run timelines.** Browser workers store each finished seed's actual observed journal (gzip in local IndexedDB); selecting a run does not re-simulate it. Filter to `timed_out`, expand the object, then search its command ID to follow its dispatch, port read, replies and coordinator outcome, or use “Show in timeline” for surrounding events. Sequence is the row number; `ms`, `dispatchMs` and `deadlineMs` are relative to simulation start. Raw port payloads retain game timestamps (origin 1,000,000 ms). Process IDs distinguish worker incarnations. The trace includes command-port waits, worker and host loss, initial network positions and sampled position changes after ambient ticks. It is an event history, not a save-state or instruction-level recording. A run ends at first exit, cutoff or error: outstanding work has no inferred outcome. Stopping a batch retains finished journals, not interrupted workers. Storage is local to the browser origin and subject to browser quota/eviction; a storage failure is reported separately from the simulation result.

**Solver exhaustion and retries.** The crawl analysis counts archived authentication sessions whose recorded reason is `solver exhausted` (the solver returned no next guess), once per host/session per run. It shows other failure reasons separately and counts targets still in `retry_wait` at or beyond their deadline at the last coordinator observation. Neither is the ten-minute whole-crawl timeout. Counts stop at labyrinth exit or cutoff and follow the current run selection.

**Where did the time go?** The crawl GUI measures event-to-event virtual intervals, not CPU samples. Inspect all measured runs (including timeouts), the ten slowest solves, or one seed with its per-PID worker breakdown. Elapsed-time rows partition the run once: before first observation of the labyrinth, then maze command in flight, or the observed state of directly adjacent workers when no maze command is running. An available link does not imply a session, sufficient charisma or a legal move. Worker-time rows instead sum concurrent crawl-worker lifetimes from launch to exit, loss or cutoff. Awaiting means a worker actually waited on its command port; startup and other between-command time are counted separately. Commands use read-to-result time; zero-duration commands may have dispatch counts without worker-time. The instrumentation does not issue game actions or change the frozen baseline.

**Browser benchmark.** Start `pnpm run tools` and open the [crawl page](../bench/dnet/crawl.html). **Run benchmark** defaults to seeds 1–25 for quick iteration, running each once. Use 1–100 for a full frozen comparison and larger fresh cohorts for promotion decisions. It uses one Web Worker per browser-reported logical core (or fewer if there are fewer seeds), reusing each worker for one seed at a time. Compare solve counts first: mean, median and p95 are simulated times for solved seeds only. **Download results** exports per-seed timings, action counts, worker-ms and any errors in seed order, including finished seeds if you stop early. Use **Replay first seed** to inspect an individual crawl.

The graphs compare completed seeds to the [pull-v1 frozen batch](../bench/dnet/crawlBatchBaseline.json): 100/100 solved, mean 159.014 s, median 144.190 s, p95 302.450 s. The exit curve counts **all matched seeds**, including failures. The per-seed timing deltas and mean RAM-clearing worker-seconds use **only seeds solved by both versions**. A negative timing delta means faster; newly solved or lost seeds are counted separately. A different game revision, charisma or scenario is not a comparable run.

**End-to-end crawl.** `node bench/dnet/crawlCli.mjs 1 600000 750 0 cruel team` runs seed 1 for at most 600000 simulated ms, starting at charisma 750, with zero fallback delay on Cruel using the team rule. Omit trailing arguments for the defaults: 600000 ms, charisma 500 (range 1–5000), `off`, `normal`, `depth`. The [browser simulator](../bench/dnet/crawl.html) runs the same crawl in a disposable worker. Both build from `../bitburner-src` or the checkout specified by `BITBURNER_SRC`; restart the tools server or rebuild after changing game revisions. For frozen comparisons point `BITBURNER_SRC` at `1da7316ffd9d` and hold seed, tier, cutoff and charisma constant. The [reference runs](../bench/dnet/crawlBaseline.json) measure cold start to the **first labyrinth exit**, not discovery. A timeout is unsolved and returns a nonzero CLI exit status. Worker time is additive across concurrent workers.

**Topology presets.** The benchmark installs the tier's progression unlocks before the game generates the network. Normal, Cruel, Merciless, Uber, Eternal, Endless, Final and Bonus have 7, 12, 19, 23, 29, 31, 36 and 36 layers respectively; Final and Bonus have distinct labyrinths. Tier differences include the maze, charisma requirements and direct augmentation checks, not just depth. Starting charisma is the effective skill; the shim does not reconstruct a full player's augmentation multipliers or economy.

**Migration pilot** (`1da7316ffd9d`, seeds 1–5, 600 s cutoff, zero delay when enabled). Each cell is **labyrinths discovered / exits reached / actual induced moves** across five runs. Moves count all successful migrations that changed the target's position, not ambient churn or charge contributions.

| Tier (charisma)  | Off       | Depth     | Focus     | Team      |
| ---------------- | --------- | --------- | --------- | --------- |
| Normal (500)     | 5 / 5 / 0 | 5 / 5 / 0 | 5 / 5 / 0 | 5 / 5 / 0 |
| Cruel (750)      | 5 / 3 / 0 | 5 / 4 / 0 | 5 / 3 / 0 | 5 / 3 / 4 |
| Merciless (1600) | 2 / 0 / 0 | 2 / 0 / 0 | 2 / 0 / 1 | 4 / 0 / 9 |

Three of the four Cruel team moves occurred after labyrinth discovery; all four moved an occupied host deeper but none extended the deepest previously observed layer. On Merciless, ordinary migration finished one of the team's nine moves after fallback charge. The team newly discovered seeds 1 and 5 but discovered seeds 2 and 3 later than control. Normal off reproduced all five frozen exit times. These small paired samples establish that coordinated charge works, not that it improves exits. Filter a journal for `migration.move` to inspect worker presence, timing and position changes.

Extending **only** the two newly discovered Merciless seeds to 1200 s let both rules finish: seed 1 exited at 1113.102 s off versus 1074.002 s team, seed 5 at 939.522 s versus 899.392 s. These were selected based on the 600 s results, not a holdout.

**Use a protected maze approach before assigning other work.** Run `run dnet.js --pinned-maze` in-game, or choose **Maze first once an approach is stasis-linked** in the simulator. The coordinator keeps its normal exploration order until a resident worker on a stasis-linked host reports the labyrinth as a neighbor. While that condition holds, it offers maze work to available adjacent workers first. It doesn't acquire extra links, cancel in-flight commands, change puzzle solvers, or require extra migrations. The default game order and frozen baseline are unchanged.

**Merciless follow-up:** charisma 1600, 1200 simulated seconds, fallback off for both standard and pinned maze priority. Comparing policy changes within identical seeds and game revisions:

| Game revision and cohort                 | Standard exits | Pinned exits | Mean seconds to exit or cutoff, standard → pinned |
| ---------------------------------------- | -------------: | -----------: | ------------------------------------------------: |
| `1da7316ffd9d`, development 6–17         |          11/12 |        12/12 |                                   940.32 → 718.25 |
| `1da7316ffd9d`, fresh confirmation 18–23 |            4/6 |          6/6 |                                  1023.99 → 944.17 |
| `e3460572ddd5`, separate check 24–26     |            3/3 |          3/3 |                                   859.99 → 693.95 |

Discovery times matched within every pair. On the six confirmation seeds, mean wall time with maze neighbors all busy at other tasks fell from 98.767 to 11.540 s. First exits (simulated seconds):

| Seed | Discovery (both) | Standard exit | Pinned exit |
| ---: | ---------------: | ------------: | ----------: |
|   18 |          585.610 |       880.422 |     855.162 |
|   19 |          840.500 |      1173.002 |    1116.752 |
|   20 |          746.550 |       timeout |    1042.892 |
|   21 |          481.690 |       867.332 |     818.232 |
|   22 |          540.990 |       823.192 |     790.432 |
|   23 |          684.880 |       timeout |    1041.522 |

For example, `node bench/dnet/crawlCli.mjs 23 1200000 1600 off merciless depth pinned`; repeat with `standard` for its control. Use **20 minutes** in the GUI to reproduce the cutoff. The one frozen Merciless regression was seed 6 (+12.420 s). Normal seeds 18–20 still solved with either policy (two faster, one tied); Cruel improved from 0/3 to 1/3 at the shorter ten-minute cutoff.

Rejected alternatives: on seeds 6–9, unrestricted team charging induced 19 moves but lost two of four exits; anchoring an idle worker beyond the first air gap with a spare stasis link also lost two. On seeds 6–17 a three-worker team restricted to occupied targets whose nominal move range extended past the furthest observed worker, after a six-second stall and only before discovery, made **zero** moves and solved 11/12 (like control). Turning off ordinary idle migrations entirely solved 10/12. Neither the frontier rule, early anchoring, nor wholesale suppression was retained.

`normal-v2` runs the shipped coordinator, worker and solvers against the game's network generation, 200 ms cycles, server movement/restarts/shutdowns, password models, sessions, packet noise, RAM clearing, stasis and labyrinth. The benchmark supplies a seeded clock and random streams so that replay does not depend on host CPU speed. It models a single BitNode 15 player without augmentations or source files, not a loaded save. The outer Netscript process/file host is adapted, worker/stasis RAM is fixed at 14.10/13.65 GB, and cache rewards, unrelated scripts, manual actions and solver CPU latency are not simulated in full. Historical `normal-v1` results used a synthetic network and must not be compared to v2. Record new references when the workload changes; preserve them when changing only the scheduler.

`pnpm run test:dnet-solvers` (`bench/dnet/`) runs every other password solver in `src/dnet/solvers` against a port of the game's generators and feedback (`ServerGenerator.ts`, `checkPassword` in `authentication.ts`, `capturePackets`), seeded, and prints mean / worst guesses per model and difficulty; unsolved servers are listed with a password to reproduce and make the run exit non-zero. `--count`, `--difficulties 10,30,60`, `--models "PHP 5.4,NIL"` narrow it. `--loss 0.2` makes 20% of the guesses time out before they reach the server, which every solver has to survive. KingOfTheHill has its own bench above, the labyrinth its own below. DeepGreen and RateMyPix.Auth take seconds per solve at high difficulty, so give those a small `--count`.

What the bench found and what changed (guesses at difficulty 60 unless noted, mean / worst):

| Model                   |                                            Before |     After | Why                                                                                                                                                                                                                                                                                                                            |
| ----------------------- | ------------------------------------------------: | --------: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| PHP 5.4 (sorted digits) |                           470 / cap, 90% unsolved |   3.6 / 4 | From 5 digits up the game returns the RMS deviation between guess and password digits. That is `sum((g_i - p_i)^2)`, hence the dot product `sum(g_i p_i)`, and the guess may be any digit string: two spread-weight guesses cut 9! arrangements to a handful. The old solver walked the permutations and ignored the feedback. |
| BigMo%od                |                           unsolved from 12 digits | 12.2 / 13 | Moduli 32, 31, 29, 27, 25, ... (pairwise coprime, product lcm(1..32) = 1.44e14) instead of the primes 2, 3, 5, ... (product 2e11); the last few candidates are split by one probe _below_ the password. Difficulty 30: 10.9 -> 7.3.                                                                                            |
| Factori-Os              |                                         119 / 124 |  72 / 116 | Password length bounds the large-prime part once the small part is known; a single missing large prime is guessed as the finished password; with two missing, the prime in the most surviving pairs is asked first. The pointless first probe "0" is gone. Difficulty 20: 117 -> 53.                                           |
| 2G_cellular (timing)    |                                         108 / 320 |  97 / 330 | Every position keeps its own next untried character, so the reply "mismatch at m" always rules one character out; nothing is re-tested and there is no separate final guess. Numeric passwords: ~52 -> ~36.                                                                                                                    |
| AccountsManager_4.2     |                                          7.2 / 10 |   5.6 / 7 | The draw is `floor(rand * 10 * (difficulty + 3) / 3)` and the length fixes the decade: at difficulty 60 the range is 100..209, not 0..999.                                                                                                                                                                                     |
| BellaCuore (range)      |                                          9.4 / 13 |  7.7 / 10 | The bounds are derived from the password (`max - 10 d - 9 <= p <= max - 10`, `min / 0.8 <= p <= (min + 1) / 0.6`).                                                                                                                                                                                                             |
| RateMyPix.Auth          |                                         132 / 139 | 114 / 122 | Frequency phase stops when every position is accounted for; placement probes two characters per guess.                                                                                                                                                                                                                         |
| NIL                     |                                         61.5 / 63 | 60.6 / 62 | Known positions ride along, so the guess that settles the last position is the password. This one is at its floor: ~half the alphabet per position, in parallel.                                                                                                                                                               |
| 110100100               | no solver for numeric passwords (difficulty <= 8) |     1 / 1 | Missing registry key.                                                                                                                                                                                                                                                                                                          |

**A timed-out guess is not a wrong guess.** The coordinator passes every failed result to `applyResult`, including the game's random request timeouts, where the guess never reached the password check. All single-shot and dictionary solvers treated that as "tried and wrong" and gave up until the coordinator's retry timer; with `--loss 0.2` they failed on 15-25% of the servers. `guessWasEvaluated` (`impl/shared.ts`) now decides: the response code when present (`GuessResult.code`, 401 = judged wrong), otherwise the message. Feedback cannot be the test — models without hint data report a judged guess with no feedback at all.

**A guess whose result never arrives must be handed back to the solver.** Some paths drop a result instead of applying it: a transient failure (503 / "Service Unavailable"), a stale neighbour link, a worker that dies or times out. They clear `pendingGuess`, but a solver that keeps a "guess in flight" flag (`dispatched`) stays set forever, so the next `nextGuess` returns null and the coordinator closes a perfectly solvable session as `solver exhausted` — observed in game as a KingOfTheHill d7 server ending after three probes. Before each `nextGuess` the dispatch loop now calls `solverBridge.forgetGuess`, which lets the module's new `abandonGuess` clear that flag; the solver then re-asks the lost guess, which is exactly right because the server never judged it. Only modules that opt in are touched, because `dispatched` means "no more guesses" for the single-shot solvers.

**A judged guess whose feedback could not be read is not a wrong guess either.** For a normal (non-labyrinth) server the game returns only `{success, code, message}` from `authenticate` — the model feedback (altitude, "Higher"/"Lower", charset, …) exists only in the server log, which `heartbleed` exposes as the JSON of the `PasswordResponse`. The log holds 200 lines and noise is injected every `logTrafficInterval` (1-2 s at high difficulty), so on a busy server the auth entry can rotate out of reach before it is read; the worker now peeks 10 at a time for at most 3 rounds and then gives up with `no auth feedback (…)`. That result used to carry `code: 401`, i.e. it told every solver "judged wrong, cross it off" — which for the single-shot models meant `finishSingleShot` marked them done and the target died as `solver exhausted` on the very next tick. It now carries **no code**, and `isNoAuthFeedbackMessage` (`worker/protocol.ts`) makes `guessWasEvaluated` treat it as not judged, so the solver asks the same guess again instead of losing the server.

**Bound the re-asks (`MAX_UNJUDGED_STREAK = 6`).** Every result that leaves the solver with nothing new makes it ask the same guess again, which is right once and fatal in a loop: a server whose log keeps rotating, or a charisma-gated one that never answers, would re-authenticate forever at ~4-5 s a go. The coordinator counts consecutive unjudged results per target and, at 6, parks it through the normal exhausted path (`retryAt = +20 s`, then a fresh session) with the reason recorded as `no judgeable result after N attempts: <message>`. Any judged result resets the count, and a new session clears it.

Rules the generator-derived bounds follow: anything inferred from the generator rather than answered by the server is soft. The range solvers reopen to the hint's own bounds if the bisection runs dry, and Factori-Os reopens the large-prime count and redoes the small part, so a server whose `difficulty` does not match its password still gets solved, only slower.

Left as found: the dictionaries (TopPass 19 / 53, EuroZone 3.4 / 10) get no feedback, so walking the list is all there is; OpenWebAccessPoint (2 or 3 guesses) is at its floor. **DeepGreen** (Mastermind: 18 guesses for 10 digits, 51 for 10 alphanumeric characters) and the placement half of **RateMyPix.Auth** are the two with real room left — a consistent-candidate strategy might reach ~13 and ~25 for DeepGreen (estimates, not measured) — but both need a sampler for huge constrained spaces, which a first prototype did not make reliable.

#### All-solvers tab (browser)

The second tab of `bench/koth/kingOfTheHillViz.html` runs the two CLI benches above in the browser, from the same cores (`dnetSolverBenchCore.ts`, `labyrinthBenchCore.ts`, plus `kingOfTheHillCore.ts` for a KingOfTheHill row). `bench/dnet/allSolversTab.ts` builds the tables and hands one cell at a time (model x difficulty, or labyrinth x worker count) to `allSolversWorker.ts` workers, cheapest cells first; DeepGreen and RateMyPix.Auth get their own, smaller test count. A cell shows `mean / worst`, a red `!n` for unsolved runs, and the details on hover. The page creates the workers and passes the factory in (`initAllSolversTab(() => new Worker(new URL(...), { type: "module" }))`), because `import.meta.url` only type-checks in a page script. The KingOfTheHill sweep starts when its tab is first shown, not on every load.

**Labyrinth replay.** `LabRun` in `labyrinthBenchCore.ts` is `runLab` one tick at a time; the replay steps it and draws the solver's state with `buildLabyrinthMapReact` from `src/dnet/ui/labyrinthMap.ts`, the view the game's dnet dashboard shows. That view gets React from `window.React` (`getReact()`), and it only calls `createElement` with plain tags, so the page installs `bench/dnet/domReact.ts` there: a `createElement` that builds DOM nodes (style objects, SVG attributes, nested child arrays; no components, no hooks). A change to the in-game view therefore shows up in the page unchanged, and a view that starts using components or hooks needs a real React on the page instead. "Maze #" picks the n-th maze of the table's seed stream (`labSeedAt`), so a bad cell can be replayed.

#### Labyrinth benchmark

`pnpm run test:labyrinth` (`bench/dnet/labyrinthBench.mjs`, core in `labyrinthBenchCore.ts`) runs the labyrinth solver (`src/dnet/solvers/labyrinth/`) against a seeded port of the game's maze generator and of what `authenticate` / `labreport` / `labradar` answer (`../bitburner-src/src/DarkNet/effects/labyrinth.ts`). Every one of those calls takes the same time in the game, so the bench counts actions: _ticks_ is wall clock (each connected worker acts once per tick), the number in brackets the total over all workers. `--workers 1,4,8`, `--count`, `--seed`; `--disconnect 0.005` (chance per tick that a worker loses the labyrinth; half of the returning ones are new scripts, which the game puts back at the start), `--loss 0.1` (answers that never arrive), `--stagger 10` (workers join one by one), `--unknown-host` (solver not told which labyrinth it is), `--rebuildAt 30` (the game swaps the maze mid-run). An unsolved run makes it exit non-zero.

Ticks until some worker reaches the end, mean / worst:

| Labyrinth                                      | Shortest route | 1 worker, before |   1 worker | 4 workers, before | 4 workers | 8 workers |
| ---------------------------------------------- | -------------: | ---------------: | ---------: | ----------------: | --------: | --------: |
| `th3_l4byr1nth` 20x14                          |             17 |         98 / 160 |  21.7 / 33 |           50 / 71 | 19.4 / 29 | 19.1 / 29 |
| `cru3l_l4byr1nth` 30x20                        |             34 |        177 / 380 |  45.4 / 77 |         104 / 167 | 38.0 / 65 | 37.3 / 65 |
| `m3rc1l3ss_l4byr1nth` 40x26                    |             53 |        384 / 756 | 70.3 / 145 |         213 / 313 | 60.9 / 97 | 59.3 / 97 |
| `ub3r_l4byr1nth` 60x40 (and the four after it) |            112 |      ~800 / 1436 |  174 / 361 |        ~420 / 638 | 135 / 226 | 125 / 207 |

("Before" was measured on 40 mazes, 6 for the 60x40 one, because the old solver was slow to simulate.) Every worker starts at the start, so the shortest route is the floor for wall clock no matter how many workers there are.

What the solver relies on, all of it from the game source:

- **A move's reply carries the new position and the walls around it** (`message`: "You have moved to x,y." / "... still at x,y.", `data`: the 3x3 tiles around the worker). The old solver called `labreport` after every move, which was half of all actions. `labreport` is now only used when a worker's position is unknown: when it joins, and after an answer that could not be read. A request timeout leaves the worker where it was and costs nothing but the retry.
- **The end is known up front.** It is the bottom-right cell; from the fourth labyrinth on it is moved inwards by 0, 2 or 4 tiles per axis, which leaves nine cells, and one `labradar` near the corner settles which. `geometry.ts` gets the size from the host name. The old solver found the end by scanning with `labradar` every six tiles.
- **A labyrinth is four perfect mazes in a 2x2 block** with exactly one gap in each wall between them, each gap from a short list of positions (`geometry.ts`). So there are two routes, through the top-right or the bottom-left quadrant, and the estimate of the remaining distance runs through the gaps: where a gap is not found yet, through the mean of where it can still be.
- **Each quadrant is a tree**, so whatever lies behind an unexplored cell stays inside the pocket of unexplored cells it is in. A pocket holding no cell that leads on (one next to a possible gap, or one the end can be) is never entered.
- Workers walk to the reachable unexplored cell with the lowest `moves to get there + 2 x estimated moves from there to the end`, one worker per cell, cheapest pair first. All of them share one map; a worker that leaves loses only its session.

Swept and not adopted: scanning for walls with `labradar` (one scan shows nine cells, but a worker has to walk the route anyway and the mazes' dead ends are long; 1-5% slower), spreading workers over quadrants (no effect), weights other than 2 (2..5 within noise, 1 about 30% slower on the big labyrinth).

Rules the layout knowledge follows: it is soft. An observation that cannot happen in the layout switches `geometry.ts` off for that labyrinth (`geometryOff`); an observation that contradicts the map (the game builds a new maze without notice) throws the map away and reads every worker's position again. Without geometry (`--unknown-host`, or a labyrinth name the table in `geometry.ts` lacks) the solver heads bottom-right and scans with `labradar` every six tiles until the end shows up: 221 / 481 for one worker on the 60x40 labyrinth.

Under churn (`--disconnect 0.005 --loss 0.1 --stagger 10`) the 60x40 labyrinth takes 269 / 772 ticks with one worker and 188 / 363 with four. A worker that comes back as a new script starts over at the start and has to walk the known route again, which the solver cannot shorten: a stasis-linked neighbour is what keeps a walk of 100+ moves alive.

#### Batch (HWGW / HGW) simulator

`bench/batch/` runs the shipped batch pipeline against simulated servers. `batchSimCore.ts` is the model
and the driver; the CLI (`pnpm run test:batch`, `batchSim.mjs`) prints, per target, the numbers
`batch.ts` shows in its _Results_ tab — predicted vs simulated cycle time, hack income, and the target's
money/security when the cycle ends — and the page (`batchSimViz.html`, served by `pnpm run tools`) draws
the same run as money and security over time. The section below records what the bench found and fixed;
it is also the regression test for those fixes (`--strict`).

The model is a port of the game (`Hacking.ts`, `Server/formulas/grow.ts`, `ServerHelpers.ts`
`numCycleForGrowthCorrected` / `getWeakenEffect`, the `Server` constructor's `moneyMax = 25x` and
`minDifficulty = round(sec/3)`, `PersonObjects/formulas/skill.ts`, and the delay-then-effect order of
`ns.hack/grow/weaken`), while the pipeline itself is not reimplemented: `calculateBatchThreads`,
`calculateBatchTimings`, `analyzeServerThresholds`, `prepareServerMultiNode` and `executeBatches` are
the shipped functions, run through a fake `NS`. (`analyzeServerThresholds` lives in
`libraries/thresholdSearch.ts` and the bench imports it from there, so the search runs without pulling in
the tail-UI imports `findBestTarget.ts` needs. Its score is a sawtooth in the steal, because the batch
count is a whole number, so after the log-space ternary search it also walks the hack thread count on a
geometric grid and refines around the best point; without that a one-host farm got one batch taking
nearly everything where twenty small ones cycle 3.5x the money.) `exec` schedules an operation for `now + duration + additionalMsec`,
keeps the RAM reserved until it lands, applies the effect in finish order, writes `ns.hack`'s return into
port 21 (capacity 50, oldest dropped), and the clock only moves when the batch code sleeps. The hack roll
is keyed by pid rather than drawn from one stream, so two runs of the same scenario agree operation by
operation however the variants differ around them. Nothing is stubbed out of the parts that matter, so a
mistake in the thread math shows up as the target not returning to max money / min security.

Defaults: nine foreign servers from `servers.ts` (BitNode 1 values) at the hack level each becomes
interesting at, plus one unprepped run that exercises the prep estimate; home `1024GB/8c` and six
`512GB/1c` purchased nodes, `homeReserveGb` 150, `batchDelay` 5 ms. `--target`, `--level`, `--prep`,
`--seed`, `--home-ram`, `--home-cores`, `--node-ram`, `--node-cores`, `--node-count`, `--reserve`,
`--delay`, `--verbose` (first cycle's op timeline) narrow or re-shape it, and `--hwgw`, `--ram-placement`
switch the two strategy flags off (both default on); the page has the same fields and persists them in
localStorage.

**Worker farms.** `--farm purchased` (the default) is the cloud pool above: home 8 cores and 1-core
nodes. `--farm world` uses the servers the game itself builds — `WORLD_SERVER_SHAPE` is the
`maxRamExponent`/`networkLayer` pair of every server in `servers.ts` that has RAM at all, and
`buildWorldFarm` draws RAM and cores exactly as `initForeignServers` does: RAM = `2 ** random(min, max)`,
cores = `random(ceil(layer / 2), layer)`, independent of each other. `--farm both` puts the two pools
together; `--farm-min-ram <GB>` (default 64) drops hosts too small to be useful.

The floor is not cosmetic. `calculateBatchThreads` refuses a threshold unless the whole batch's four
operations fit inside the _smallest_ node's free RAM, so a pool that still contains n00dles (4 GB)
throws "cannot find a hack threshold" — the honest outcome of nuking everything, and the reason the
script's `workers: "auto"` only picks the nuked pool when it beats the purchased one. On a nuked farm the
smallest node therefore caps the batch size, so the batches come out thin (a few hack threads) and the
income is dominated by how honestly each batch is priced — which is why the world farm is the sharpest
test of the accounting fix. Every farm holds 0 deviations now; before the fixes it was 32 (purchased),
10 (world) and 19 (both).

Two kinds of check, reported per scenario: **pipeline** checks fail the run (they mean the simulation and
the batch code disagree — a refused `exec`, no batch fitting, a batch the plan predicted that did not run,
a cycle that overruns the prediction beyond the collector's poll interval, or income that never reaches the
port), **model** checks say a prediction did not hold and are informational unless `--strict` is passed.

**What the bench found, and what the pipeline does now.** The simulator was built to answer one
question: does `batch.ts`'s prediction survive the game's formulas? It did not, in three places, and all
three are now simply how the pipeline works — no option, no legacy branch:

| Fix                                      | Where                                                            | What was wrong                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Size for the weakest worker              | `getThreadMathCores` (`ramUtils.ts`)                             | The thread math used `nodes[0]`'s cores (home, usually the strongest), but the game scales weaken and grow by the cores of the host that _runs_ the op, and batches are placed by RAM alone. On a 1-core cloud server a weaken thread removes 0.05 instead of 0.0719 and a grow thread gets 1/1.4375 of the growth log the count assumed, so every batch leaked a little security and money and the leak compounded with the batch count. The math now uses `min(cores)`, which holds on every host; stronger hosts then over-deliver.                                                                         |
| Price each batch by its own hack threads | `calculateBatchSteal` (`batchCalculations.ts`), `executeBatches` | `moneyPerBatch = moneyMax x (1 - threshold)` ignores that `calculateHackThreads` floors, so a batch claimed up to one thread's worth more than it steals — 10% at high thresholds, and a threshold that floors to zero hack threads claimed money it could not take at all. Worse, the cycle's income was priced at the _first_ batch's thread count, while `executeBatches` recomputes each batch against predicted XP growth and later batches need fewer threads. `executeBatches` now returns `predictedHackIncome`: the sum of `calculateBatchSteal` over the batches it placed, each with its own count. |
| Ramp the prep grow                       | `prepareServerMultiNode` dry run                                 | It applied every grow at the iteration's _starting_ security with one multiplier; in the game the grows land one after another and each fortifies the server before the next (`processSingleServerGrowth`), so later threads grow against higher security and against their own host's cores.                                                                                                                                                                                                                                                                                                                  |

Measured on the default farm (8-core home, 1-core purchased nodes) as model-check deviations, before and
after:

|                  | Deviations | What it looked like                                                                                                  |
| ---------------- | ---------: | -------------------------------------------------------------------------------------------------------------------- |
| the old pipeline |         32 | every target ended short (88.88% money, +0.4385 security on joesguns) and prep was estimated at 70.0s against 128.8s |
| now              |          0 | 100.000% money, +0.0000 security, prep 70.0s against 70.0s                                                           |

The threshold the search picks moved with the fix too (93.40% versus 86.76% on `joesguns --prep`, and
95.02% once the top-up knobs stopped padding the thread counts), because pricing the batch honestly
changes which threshold wins: the fixed run runs fewer, cheaper batches, but it starts the next cycle
prepped instead of re-prepping. Deviations are 0 on all three farms in the _Page_ table below, which makes
`pnpm run test:batch --strict` a usable regression gate.

**The batch count is a placement, not a division.** `Parallel Batches` used to be `totalRam / batchRam`,
which assumes a batch of reference-core size. Per-host sizing makes the ops on a weak host bigger and free
RAM is fragmented, so the ratio over-promised: one scenario planned 142 batches and ran 139, and 5 of the
30 in the default set lost between one and five. `planBatches` now runs the same op planning and the
same packer as `executeBatches` without touching a node, and the plan and the run share its count — cycle
time, money/cycle and money/second are predicted from what will run, and `executeBatches` is capped at that
number. The packer, the "could only fit N of M" log and the bench's _every planned batch ran_ check stay:
they now only fire when the farm changes between the plan and the exec (another script taking RAM, a node
losing root), which is exactly the case an exact plan may not assume away.

What that leaves on the money side is failed hacks: `hackChance` is `skillChance x (100 - minDifficulty)/100`,
so it is below 1 even on a prepped target and a cycle earns only that share of what its threads could take.
The script and the bench now predict `predictedHackIncome x hackChance` — the average cycle, with the chance
printed next to it — and keep `landed/total` as the report. Over 8 seeds x 10 scenarios the expected total
lands within 0.4-1.1% of the actual one (slightly low, because the player levels up during a cycle and the
live chance with them) where the best case was 15-18% too high; one scenario still swings +-2-10%, which is
the binomial of the 7-139 hacks it lands. The bench's model checks still compare the _best case_ with what
the landed hacks could take, so a thread-math error cannot hide behind a rolled hack.

**Two batch shapes: `batchStrategy`.** HWGW lands hack, weaken, grow, weaken one delay apart, which needs
four delays per cycle and two weakens per batch. HGW (`batchStrategy: "hgw"`, the default) drops the
first weaken: hack at `T - 2d`, grow at `T - d`, and a single weaken at `T` that clears _both_ operations'
security. It is three delays per cycle and one operation fewer per batch. The catch is the grow: it has to
run while the hack's security is still up (and before the weaken removes it), so it is sized at
`minDifficulty + hackSec` instead of at the floor (`wknServerInstance`, `calculateBatchTimings`). Both
shapes share the same thread sizing, the same packer and the same cycle prediction —
`calculateBatchTimings` returns three or four slots and `predictCycleTime` accounts for
`operationsPerBatch` delays.

The trade is threads against operations: HGW carries a fatter grow and one weaken instead of two, so it
fits in less RAM per batch and can afford more batches per cycle on a RAM-bound farm. Measured as total
money/second over the ten scenarios, all at 0 deviations, averaged over 20 / 12 / 8 seeds (a
single seed swings 10% either way, because a failed hack skips its batch's income):

| Farm                 | HWGW / RAM | HWGW / per-host | HGW / RAM | HGW / per-host |
| -------------------- | ---------: | --------------: | --------: | -------------: |
| purchased (20 seeds) |   4.464m/s |        4.624m/s |  4.369m/s |   **4.625m/s** |
| nuked world (12)     |   4.087m/s |        4.182m/s |  4.143m/s |   **4.250m/s** |
| both (8)             |   7.588m/s |        7.676m/s |  7.631m/s |   **7.750m/s** |

The placement is the part that always pays (+3.3% / +2.3% / +1.2% over RAM placement). The shape is
close to a wash: HGW and HWGW/per-host tie on the purchased farm, and HGW is 1.6% / 1.0% ahead on the
world and combined farms, where the extra batch per cycle is worth more. HGW also loses its symmetry
without per-host sizing — `HGW / RAM` is the worst column on the purchased farm — because the fatter grow
made it size one global count for a farm that cannot use it. So the shipped defaults are
`batchStrategy: "hgw"` and `threadPlacement: "perHost"`
([batchOptions.ts](../src/libraries/batchOptions.ts)): best or tied on every farm, never the worst.
Neither changes what the pipeline does — both change how the same plan is shaped and placed, and both are
single fields swapped from the bench, so `--hwgw` and `--ram-placement` still run the other combination.

**The two top-up knobs now do nothing.** `growThreadsTopUp` and `weakenSecurityTopUp` used to pad the
thread math by 10% and 1% (`Math.ceil(base * 1.1)`, `ceil(secDelta * 1.01)`). They were compensating for
the undershoot the three fixes above removed: with exact math and the game clamping money at `moneyMax`
and security at `minDifficulty`, the surplus threads buy nothing — they only take RAM from batch slots.
Measured with the paddings off, 0 deviations and exactly 0 residue (`moneyMax - endMoney` and
`endSecurity - minDifficulty` both 0) on 5 seeds x 3 farms, for all four strategy combinations. They now
default to 1, meaning "exactly what the formula asks for", and the additive branch in
`calculateGrowThreads` is gone so 1 means 1; both remain as parameters for deliberate experiments, and a
value below 1 undershoots. Turning the old defaults back on costs 8-13% of the income, so that is where
the growth in the table above came from (the single-seed numbers before this change were 4.274 / 4.443 /
4.534 / 4.770 on the purchased farm).

**Every money figure is the player's share, and BitNode-8's share is zero.** A hack removes `steal` from
the target but pays `steal x ScriptHackMoneyGain` (`helpers.hack` in NetscriptHelpers), so `batch.ts` reads
`ns.getBitNodeMultipliers().ScriptHackMoneyGain` and folds it into `Money/Batch`, `Money/Cycle`,
`Money/Second` and the `Hack $ / cycle` prediction. In BitNode-8 that multiplier is **0**: the batches drain
the target and grow it back, the port collects a real report per hack, and the player earns nothing — the
config table now says so in a `BitNode Hack $` row instead of promising ~200m a cycle. The bits are still
worth running there for hacking XP and for the stock influence the `stock` flag on `hack`/`grow` adds; only
the money means nothing.

**No batch may be sized below one thread, and the search stops where threads stop making sense.** The
threshold is "share of the money left after the hack", so the hack threads are `floor((1 - threshold) /
hackPercent)` — below one for any threshold above `1 - hackPercent`, which is only 0.4% for a strong player
(`calculatePercentMoneyHacked` caps at 1/240 per thread). The fit loop used to raise the threshold towards 1
until a batch fit `nodeRamLimit`, which drove the count to zero and made `ns.exec` throw
`threads must be a positive integer, was 0`; the batch then either crashed or, before the throw was noticed,
stole nothing while its grow restored almost nothing, draining the target. `calculateHackThreads` now floors
at 1, `calculateBatchThreads` caps its search at `1 - hackPercent` (the smallest steal it can express, which
also keeps the grow sized for the steal it actually makes), and a farm whose smallest node cannot hold even
that one-thread batch fails with `Cannot find a hack threshold that fits in minimum node RAM` instead. The
bench's fake `ns.exec` refuses a non-positive thread count exactly as the game does, so "every exec started"
catches a regression.

**`threadPlacement`: size for the weakest worker, then rescale.** Sizing for the weakest worker is safe
but pessimistic: an op that lands on home does 1.4375x what its thread count assumes, so the farm carries
surplus threads. `threadPlacement: "perHost"` rescales each grow/weaken op to the cores of the host that
runs it (`threadsForHost`, `ceil(threads x coreBonus(ref) / coreBonus(host))`). Both effects are linear in
`threads x coreBonus`, so the rescale reproduces the planned effect up to rounding, and `hack` is never
touched — `calculatePercentMoneyHacked` has no cores term.

Getting it exact needed one non-obvious piece: grow is only _partly_ core-scaled. Its money effect scales
with the runner's cores, but its security cost is per thread — `growthAnalyzeSecurity` is
`2 x ServerFortifyAmount x threads` with no cores term
([NetscriptFunctions.ts](../bitburner-src/src/NetscriptFunctions.ts)) — so a grow rescaled up for a weak
host adds more security than the plan counted, and a weaken sized from the _planned_ count cannot clear
it (0.073-0.157 left over on four of ten scenarios). The packer places a batch's ops in order, so it
records the count each grow was actually given and re-derives the weaken that covers it from that count
(`BatchPlacement.weakenThreadsForGrow`, which re-runs the same `wknServerInstance` +
`calculateWeakThreads` pair the plan uses). In HWGW that is the batch's second weaken; in HGW it is the
only one. Hack needs no such pairing: its fortify and its steal are both per thread.

The strategy stops at batch execution: `prepareServerMultiNode` still sizes and splits prep once, because
applying the rescale there without the same pairing made the estimate _worse_ (`silver-helix --prep`:
223.8s predicted / 509s actual, against 223.8/362.1 unscaled), and prep is already exact.

One thing the bench reports rather than fixes: a failed hack (`hackChance` is `(100 - security)/100` at
best, so it never reaches 1) skips its batch's income. It is normalised out of the income checks and
shown per scenario.

**Page.** `pnpm run tools` -> _Batch simulator (HWGW / HGW)_. The scenario and farm fields are the CLI's
flags (including _Farm_, which switches the worker pool between purchased, nuked world and both). Under
_Strategy_ two checkboxes — _HGW batches (one weaken)_ and _size each op for its host_ — pick what the
shipped pipeline runs, and every run measures all four combinations on the chosen farm in module workers,
so the charts show the two shapes and the two placements side by side whatever is selected; the selected
combination is highlighted in the table and named on the _variant_ card.

The charts are the target's money (share of moneyMax) and security over the cycle with one line per
variant, drawn as steps because a server only moves when an operation lands; the x axis starts at the
first operation, since a cycle waits out the whole weaken time and then lands inside a few hundred
milliseconds. Both y axes are computed from every variant, not just the drawn ones, so switching a line
off never rescales the picture, and a degenerate range keeps a floor under its span so a target that
never moves is a visible flat line rather than a blank chart. One table under both charts doubles as the
legend (the swatch sits in the variant cell, next to its name): a row toggles that line in both charts,
the last visible line cannot be switched off, and `use` loads that variant into the checkboxes.

Every line returns to the dashed `moneyMax` line every batch and holds the dashed `minDifficulty` — that
is the whole point of the fixes, and a run where either sawtooth walks downwards is a regression. The
four lines differ in _how much_ they steal per cycle, not in whether they land cleanly.

Series colours: RAM placement grey `#5f5f5f`, per-host placement white `#ffffff` (drawn last, so it is
the line on top). Lines are stacked by a `rank` on the variant rather than by their order in the table.

### Special considerations

- Game environment restrictions require careful DOM access patterns
- Memory constraints affect script design
- Real-time file syncing enables rapid development iteration
- Visual modification scripts use extensive DOM manipulation and CSS injection
- **The tail window is re-rendered in full on every update, so its helpers must not force layout.**
  `scriptLogUi` turns the builder's tree into a fresh React element on each render (`clearLog` +
  `printRaw` + `renderTail`), and the render path then restores the scroll offset. A scroll restore
  that reads `scrollHeight`/`clientHeight` — or scans the tail with `getComputedStyle` — pays a full
  layout/style pass per call, and the tail can hold thousands of table cells, so the game's frame
  rate collapses once a dashboard grows. A DevTools profile of `dnet` + `stockTrader` at ~25k nodes
  put **49% of the renderer's CPU inside `applyTailScrollPosition`**, with `renderTabbedTailLog` →
  `renderScriptLog` on the stack for every update and the rest in React DOM churn (`removeChild`,
  `appendChild`) and `UpdateLayoutTree`. Rules: compare `scrollTop` before writing it and let the
  browser clamp (it clamps assignments anyway, so the read-back is unnecessary);
  `isVerticallyScrollable` checks `scrollHeight` before `getComputedStyle`; one scrollable scan per
  render generation (`tailRenderSeqByPid`); and tab chrome is written through `setStyleIfChanged`.
  Render cadence belongs to the caller (dnet throttles to 400 ms) — do not render a dashboard more
  often than that, and cap any table to a display limit.
- **Window drags restyle the whole page unless `primeDragSelectionStyle()` has run.** react-draggable
  (bundled in the game) creates `<style id="react-draggable-style-el">` on the first drag containing
  `.react-draggable-transparent-selection *::selection {all: inherit}` and toggles that class on
  `<body>` for every drag. Matching a rule against every element's `::selection` pseudo style costs a
  full-document restyle on both the start and the stop of a drag: in a DevTools profile of a finished
  run with its tail windows still open that was **70 ms over 44 351 elements at drag start and 65 ms
  over 22 199 at drag stop** — a ~135 ms hitch per window move, while the rest of the drag averaged
  2 ms per mousemove. The library only creates the element when it is missing, so `scriptLogUi`
  seeds it with `.drag{user-select:none}`, which keeps drags from selecting anything and leaves the
  class toggle matching no rule. Tails get this through `primeTailLogChrome`. Do not reintroduce
  document-wide `*` selectors that depend on a class the game toggles, and remember that every such
  style pass scales with the page's element count.
- **A tail only redraws when something it draws changed.** `ScriptLogBuilder.render` keys the build
  (sections, table rows, layout) and returns before building, printing or resizing when the key
  matches the last render, or when the window is minimized / the game tab is hidden (the key is then
  dropped, so the first visible tick catches up). Opaque `react()` sections need an explicit
  `signature` — without one the builder cannot tell and always redraws; derive it from exactly the
  fields that node renders. A dashboard that draws live clock text can never skip.
  `globalThis.__tailPerf = true` in the console logs build/React/chrome milliseconds and the skip
  ratio every 25 renders.
- **React is handed back whole subtrees it has already seen.** Cell/header/table styles are cached
  by their variant, row click handlers call through a per-table box, and `buildReactTable` returns
  the cached `tr` element for every unchanged row (keyed by `elementKey`, which `ScriptLogBuilder`
  derives from pid/tab/section). React bails out on `oldProps === newProps`, so an unchanged row
  costs nothing at all. Anything that mutates a style object returned by a builder, or adds a prop
  whose value the row cache does not key on, shows a stale cell — when adding a table option, extend
  the row `flags` in `buildReactTable` too.

### In-game UI text

Scripts that render in the game (tail logs, `printRaw`, terminal output, floating windows) should match the game's visual language:

- Use plain ASCII for labels and status text (letters, numbers, basic punctuation)
- Do not use decorative Unicode (arrows, bullets, emoji, box-drawing, fancy dashes, etc.) — they clash with the game's monospace UI
- Prefer styling (background color, font weight) over symbols to indicate state

## Instructions for agents

- **Always consult `NetscriptDefinitions.d.ts` when working with NS API functions** — it contains complete documentation, RAM costs, and type signatures
- **For game UI / `Player` / infiltration internals**, read `../bitburner-src` on the **`stable`** branch instead of fetching GitHub raw URLs
- Do not run linter, TypeScript checks, or build commands unless explicitly requested by the user
- Do what has been asked; nothing more, nothing less
- Do not create files unless they are absolutely necessary for the goal
- Prefer editing an existing file over creating a new one
