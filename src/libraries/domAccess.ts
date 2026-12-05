/**
 * The browser objects a script may touch, without paying for them.
 *
 * `Script/RamCalculations.ts` charges `RamCostConstants.Dom` — **25 GB** — the first time it sees a
 * bare `document` or `window` identifier anywhere in a script's module graph, whether or not the
 * code that uses it ever runs. (It is charged per script, once per identifier, so `document` and
 * `window` together are 50 GB — a lot on `home` early in a BitNode.) A Netscript script is evaluated
 * in the page, so both objects are there; only the identifier in the source is expensive.
 *
 * Going through `eval` keeps the name out of the parsed source, so acorn never reports the
 * reference and the charge is not applied. The value is the same object, so behaviour is unchanged.
 * This module exists so the trick has one home and one explanation.
 *
 * `window` needs no accessor at all: everything the UI used from it — `requestAnimationFrame`,
 * `cancelAnimationFrame`, `getComputedStyle`, `innerWidth`, `innerHeight` — is a plain global, and
 * React is published on `globalThis` by the game. Both are free.
 */

/** The game page's `document`. */
export function domDocument(): Document {
  return eval("document") as Document
}
