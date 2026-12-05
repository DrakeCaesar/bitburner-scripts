/**
 * Stand-in for the game's `@player` alias, which `Netscript/RamCostGenerator.ts` imports for one
 * thing only: `SF4Cost()` reads `Player.bitNodeN` and `Player.activeSourceFileLvl(4)` to decide
 * whether a Singularity cost is 16x, 4x or 1x. Everything else in the RAM table is a constant.
 *
 * Override with RAM_BN / RAM_SF4 when the numbers matter (e.g. checking a BN4 run).
 */
const bitNodeN = Number(process.env.RAM_BN ?? 1)
const sf4Level = Number(process.env.RAM_SF4 ?? 0)

export const Player = {
  bitNodeN,
  activeSourceFileLvl(n) {
    return n === 4 ? sf4Level : 0
  },
}
