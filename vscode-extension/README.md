# Bitburner RAM

Shows what the game will charge for your scripts, computed by **the game's own calculator** (bundled
from `bitburner-src`), not by a re-implementation.

## What you see

**In the editor**, for any file under `src/` — here `src/stockTrader.ts`:

```
  35.55 GB │ /**
           │  * Stock trader: allocate by the edge that will be left …
           │  */
           │ import { NS } from "@ns"
           │
   1.75 GB │ import { … } from "./libraries/batchCalculations.js"
           │ import { … } from "./libraries/stock/config.js"
           │ …
  25.10 GB │ import { … } from "./libraries/stock/trader.js"
```

- the **total** on the first line (green, bold);
- the RAM each **`import` brings in**, including that module's own imports (**blue**);
- the RAM each **line of this file** adds to the bill (**blue** too — it is the same kind of number:
  what this file makes the script pay);
- `↳` on a line that calls something already paid for (grey) — hover it to see where the charge is;
- every other line gets an empty cell, so the column stays aligned.

**One caveat about the column.** A number before the code pushes the code right. A view that draws rows
of its own — the removed lines in a diff, the preview of a pending Copilot edit — never goes through
the document, so no decoration can pad those rows, and the code jumps sideways against them. If that
bothers you more than the column is worth, set `bitburnerRam.columnPlacement` to `end`: the numbers are
then appended after each line instead, which never shifts anything.

An import statement can never own a charge: the game's walker does not descend into
`ImportDeclaration` at all, so a binding is not a reference. Blue therefore means "this is where the
script pays for it", never "this is mentioned here".

A name costs its RAM **once per script**, at its first reference — so the number next to a line is the
same number the type definitions report (`@remarks — RAM cost: 2 GB`), and the `↳` lines cost
nothing. Hover anything for the names behind it. The status bar shows the active file's total; the
sidebar shows the whole tree.

**In the Explorer sidebar** ("Bitburner RAM"): every entry script by cost, expanding into the modules
it pulls in, expanding into the functions that cost RAM. Clicking a row opens the file at the charge.

## Refreshing

A price is only a walk of one module's import graph, so a price depends on nothing but the text of the
modules it reads. Prices are cached per module on that basis:

- **switching files** repaints the margin from the cache on the same click — no re-analysis, no wait;
- **typing** re-prices that one file once you pause for 300 ms;
- **saving** re-reads `src/`, re-transforms only the files whose text changed, and re-prices only the
  scripts whose imports those files appear in;
- **Bitburner RAM: Refresh** drops everything (a settings change does the same, as it reloads the game
  bundle).

A **diff view** gets no numbers at all: its removed lines are drawn by the diff renderer rather than by
the document, and the original side is not what the workspace prices. The status bar keeps the cached
total; open the file itself for the per-line numbers.

## Settings

| Setting                        | Default |                                                                                |
| ------------------------------ | ------- | ------------------------------------------------------------------------------ |
| `bitburnerRam.sf4`             | `3`     | Source-File 4 level. With none, the game charges Singularity functions 16x.    |
| `bitburnerRam.bitNode`         | `1`     | BN4 removes the Singularity surcharge.                                         |
| `bitburnerRam.showTotal`       | `true`  | Total on line 1.                                                               |
| `bitburnerRam.showImportCosts` | `true`  | Per-import subtree cost.                                                       |
| `bitburnerRam.showLineCosts`   | `true`  | Per-line cost.                                                                 |
| `bitburnerRam.columnPlacement` | `start` | `start` puts the numbers in a left column; `end` appends them after each line. |
| `bitburnerRam.reserveColumn`   | `true`  | Pad every line so the start column is aligned instead of ragged.               |

## Why the numbers are exact

The hard part is the walk: `RamCalculations.ts` builds a pessimistic dependency graph over every
`Identifier` node of every reachable module, then charges each name once. That is why a `{ window: 20 }`
object key costs 25 GB, and why a hand-rolled preview drifts. This extension ships that file, compiled
from a `bitburner-src` checkout, and feeds it the same per-module JavaScript Viteburner uploads.

The bundle is built when the extension is packaged, so the version it reports (`bitburner-src@<commit>`,
shown in the status bar tooltip) is fixed at install time. Rebuild with `pnpm ram:extension` to follow a
newer game.

## Commands

- **Bitburner RAM: Refresh** — rebuild everything (also the way to pick up a new game checkout).
- **Bitburner RAM: Copy report for this file** — the module tree as text.

Requires a workspace with `src/` and a `pnpm run dev` (Viteburner) layout. The CLI equivalent is
`pnpm ram <name> --lines`.
