# Local RAM reporting

`pnpm run ram` prints the RAM the game would charge for the scripts in `src/`, without launching the
game, uploading anything, or copying the game's cost table.

```
$ pnpm run ram
bitburner-src@1da7316ff
BN1, SF4 3  ->  Singularity costs x1

corporation.js                                   432.60 GB
autoInfiltration.js                               90.00 GB
visitInfiltration.js                              66.65 GB
ipvgo.js                                          63.95 GB
...
73 scripts at 1.6 GB base cost each (entry scripts only — --all for libraries)
```

| Command                            | What it does                                                |
| ---------------------------------- | ----------------------------------------------------------- |
| `pnpm run ram`                     | every entry script (nothing else imports it), sorted by RAM |
| `pnpm run ram stockTrader`         | one script: which modules cost what                         |
| `pnpm run ram stockTrader --lines` | the same, attributed to source lines                        |
| `pnpm run ram --all`               | include libraries                                           |
| `pnpm run ram --json`              | the whole report as JSON                                    |
| `pnpm run ram --sf4 0 --bn 1`      | early-game costs (`SF4Cost`, see below)                     |
| `pnpm run ram:extension`           | package the editor extension (below)                        |
| `pnpm run ram:parity`              | prove the numbers match Viteburner's, module by module      |
| `pnpm run ram:test`                | invariants + a mock-editor run of the packaged extension    |

`pnpm run ram stockTrader` prints the tree the sidebar shows:

```
src/stockTrader.ts  35.55 GB  —  23 modules, 71 sites
     33.95 GB  src/stockTrader.ts  (own 7.10)
       2.00 GB  getSymbols  +6 references
       2.00 GB  getPosition  +13 references
       2.00 GB  getPrice  +10 references
       ...
       25.10 GB  src/libraries/stock/trader.ts
         2.50 GB  getForecast  +3 references
         2.50 GB  getVolatility  +2 references
         2.50 GB  buyStock
       ...
        1.75 GB  src/libraries/batchCalculations.ts
       ...
      1.60 GB  (base cost)
```

A name is charged **once per script**, at its first reference, so the numbers against each
`getForecast` are the API's own cost — the same number the hover in the type definitions shows. A
`+6 references` tag means six other lines call it too; they add nothing. `own + children + base cost`
is exactly the total, for every script (`pnpm run ram:test` asserts it for all 237 modules).

## Why it is exact

The hard part of a RAM preview is the walk, not the arithmetic. `RamCalculations.ts` builds a
pessimistic dependency graph over every `Identifier` node in every module reachable from the entry
script, then charges each name once, wherever the first reachable reference happens to be. The rules
are not intuitive — counting `{ window: 20 }` as a 25 GB `document`/`window` charge is correct
behaviour, see the DOM rule in [AGENTS.md](./AGENTS.md) — and a hand-rolled copy drifts silently
every time the game changes them.

So this tool does not reimplement anything. `build/ram/bundle.cjs` bundles **the game's own**
`src/Script/RamCalculations.ts`, `src/Netscript/RamCostGenerator.ts` and `src/utils/ScriptTransformer.ts`
out of a `bitburner-src` checkout (`BITBURNER_SRC`, default `../bitburner-src`) and stamps the bundle
with the commit it came from. Upgrade the game, rebuild, and the numbers follow.

Five modules are replaced at bundle time. None of them contains RAM logic:

| Module                    | Why                                                                                                                                                                                       |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@player`                 | `SF4Cost()` reads `Player.bitNodeN` and `Player.activeSourceFileLvl(4)`; every other cost is a constant. Driven by `--bn`/`--sf4`.                                                        |
| `@babel/standalone`       | Only parses `.ts`/`.tsx` **source**. The tool feeds the calculator pre-transformed JavaScript, so `parseAST` takes the acorn branch.                                                      |
| `@swc/wasm-web`           | Used by `transformScript`, which RAM calculation never calls.                                                                                                                             |
| `Paths/ScriptFilePath`    | Imports `Paths/ContentFile` and `lodash` for validation helpers that RAM calculation never reaches. The shim repeats the game's `resolveFilePath`/`resolveValidatedDirectory` arithmetic. |
| `utils/ScriptTransformer` | Wraps the real module and memoises `parseAST` — the only expensive step, re-run for every entry script that shares a module.                                                              |

## What it feeds the calculator

The game charges RAM on the file **as uploaded**, not on the TypeScript. So the tool reproduces
viteburner's transform per module (`ts.transpileModule` with `module: ESNext`, names and imports
preserved; `@/` and `/src/` rewritten to root-absolute, `.ts` specifiers to `.js`) and keys the map
the way `home` stores files. A script whose imports only resolve after bundling will not match.

`ts.transpileModule` is used rather than esbuild so the RAM core is pure JavaScript — that is what
lets the editor extension ship it. The two were compared module by module: **all 237 produce
identical RAM**, which makes sense, because neither changes identifiers, imports or statements.

Validation: at commit `4457fab` the tool computed 88.70 GB for `autoInfiltration.js` against the game's
`mem` output of 113.70 GB — which included a 25 GB `document` charge — and 65.35 GB for
`visitInfiltration.js` against 90.35 GB. Both exact, to the reported precision.

`pnpm run ram:parity` closes the loop for _every_ script, without touching the dev server: it runs
each module through Vite's own dev transform (`server.transformRequest`, the same call `pnpm dev`
uploads from), normalises the specifiers the way Viteburner's `fixImportPath` does, and prices both
texts with the game's calculator. All 237 modules give the **same cost and the same `entries`
breakdown**. Same input text plus the same calculator means the same number the game will report.

Two things this cannot cover: the game prices what is _on home_, so a module that was edited but not
uploaded — or never uploaded at all — will differ from the workspace, and Viteburner's numbers come
from the game, so they lag the same way; this tool always describes the workspace.

## The one environmental input

Singularity functions are priced through `SF4Cost`, which multiplies by 16 with no Source-File 4, by 4
at level 1, and by 1 at level 2+ or in BN4. That is a 16x difference on `singularity.*` — the same
`autoInfiltration.js` is 90.00 GB at 1x and hits the 1024 GB ceiling at 16x. The default is
`--sf4 3`/`--bn 1` because the surcharge is the misleading direction (everything saturates at the
cap); pass `--sf4 0` when the numbers look too good.

## Per-module and per-line attribution

`pnpm ram <name>` (and `--lines`) answers "where is this 90 GB". It is deliberately separate from the
total:

1. The total and the breakdown (`RamUsageEntry[]`) come from the game.
2. The tool collects every `Identifier` in the entry script's import graph, using the **same visitor
   overrides** the game uses — notably re-walking `MemberExpression.property`, because acorn-walk
   skips non-computed property names and `ns.stock.getPrice` is one.
3. Each charged name is assigned to its **first occurrence**, in the game's own order: the entry
   module first (source order), then imported modules breadth-first. That is how the walker's own
   queue resolves — it adds every reference in the entry module before parsing an import — so the
   charge lands where the game puts it. Later occurrences are _references_: they cost nothing and
   point at the line that was charged.
4. Each occurrence is mapped back to a TypeScript line through the transpiler's source map (a 25-line
   VLQ decoder, no dependency).

Modules are ordered breadth-first and each is charged to the **first parent** that reaches it, so
subtree totals never overlap either. Every charge is counted exactly once, which is why the parts add
up to the game's total with no scaling — `pnpm run ram:test` asserts that, plus "every reference
points at a charge that names it", for all 237 modules.

The consequence worth knowing: a line's number is **what the line adds to the bill**, not "this line
uses an API that costs 2 GB". Delete a `↳` line and the script gets no cheaper; delete the charged
one and it does.

## The editor surface

`vscode-extension/` is a small VS Code extension that presents the same `analyzeScripts` output:

- a **margin column**: the total on line 1, the RAM each `import` brings in next to it, and the RAM
  each line of the file charges (a padded column by default; `bitburnerRam.columnPlacement: end` moves
  the numbers after the line instead, so views that draw their own rows stay aligned);
- a **sidebar tree** in the Explorer: entry scripts → modules → the functions that cost RAM;
- a **status bar** total and a copy-report command.

It is a _presentation_ layer. It requires `./ram/{core,scripts,analyze,attribute}.cjs` — the very
modules the CLI uses — and does no RAM arithmetic of its own, so the two surfaces cannot disagree.
`pnpm run ram:extension` stages them with `typescript`/`acorn` into `dist/extension/`, writes the
vsix by hand (no `vsce`) and leaves `dist/bitburner-ram-<version>.vsix`; install with
`code --install-extension dist/bitburner-ram-<version>.vsix`.

`pnpm run ram:test` runs the invariants plus the extension against a fake `vscode` API, comparing
every rendered number to the CLI's.

### What is cached, and when it is dropped

A price is a walk of one module's import graph, so it only depends on the text of the modules in that
subtree. The extension leans on that:

- the attributed price of a file is cached per module and dropped only for the modules that changed —
  the file itself and anything importing it. Switching between two open files therefore re-prices
  nothing and repaints the margin in the same tick, instead of after a debounce;
- an editor switch reads `document.getText()` and compares it; identical text means no transpile, so a
  switch costs a string comparison per module;
- a save re-reads `src/` and re-transforms only the files whose text differs, then re-prices only the
  entry scripts whose import graph contains a changed module. A save that changes nothing does no work
  at all;
- **Bitburner RAM: Refresh** (and a change to the settings, which reloads the game bundle) drops
  everything.

This is where the old `bitburner-ram-usage` project went wrong: it reimplemented the walker _and_ its
own cost table, guessed TypeScript line numbers with a Jaccard-similarity heuristic over transpiled
output, and recomputed every script on every keystroke. The expensive, error-prone part was never the
UI — it was the calculator, and it was the part that was duplicated.

## Known limits

- **First reference wins.** The game charges a name once; so does the attribution. A later call site
  shows `↳` and a pointer to the charged line rather than a number of its own.
- **Namespace collisions.** `findFunc` returns the first key in `RamCosts` whose name equals the bare
  identifier, so a script using two namespaces that both have a `getPrice` pays once and the
  attribution names whichever it found.
- **Diamonds.** When two modules import the same third module, its cost is shown under the first
  parent only. The numbers add up; the second import line shows nothing.
- **Capped scripts** (≥1024 GB) report the cap; the parts are scaled down to it and it says so.
- **Generated workers** (`src/dnet/solvers/solverWorker.js`, `src/libraries/stock/simWorker.js`) are
  reported when present. They are read as text by their parent script and are not RAM-relevant, but
  `--all` will list them if they exist on disk. `simWorker.entry.*` is the actual module.
- **The extension's bundle is frozen at install time.** It reports the `bitburner-src` commit it was
  built from in the status bar tooltip; repackage with `pnpm run ram:extension` to move on.
- Full run ≈ 11 s for ~70 entry scripts (2 s transpiling, 8 s in the game's walk — `findFunc` scans
  the whole cost tree per name, which is the game's own cost model). One script with `--lines` ≈ 4 s.
