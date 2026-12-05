/**
 * Entry point of the bundled RAM core. The only real work is re-exporting the game's own RAM
 * calculator; `build/ram/bundle.cjs` resolves `@game/*` into a bitburner-src checkout and swaps the
 * four browser-only dependencies for shims.
 */
import { calculateRamUsage } from "@game/RamCalculations"
import { RamCostConstants, RamCosts } from "@game/RamCostGenerator"
import { resolveModuleSpecifier, resolveScriptFilePath, validScriptExtensions } from "@shim/ScriptFilePath"

/** Commit of the bitburner-src checkout this bundle was built from, injected by the bundler. */
export const GAME_COMMIT = __GAME_COMMIT__
/** True when that checkout had uncommitted changes, so the numbers may not match a release. */
export const GAME_DIRTY = __GAME_DIRTY__

export {
  calculateRamUsage,
  RamCostConstants,
  RamCosts,
  resolveModuleSpecifier,
  resolveScriptFilePath,
  validScriptExtensions,
}
