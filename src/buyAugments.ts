import { NS } from "@ns"
import { purchaseAugmentations } from "./libraries/augmentations.js"
import { closeStockPositions, hasStockPositions } from "./libraries/stock/positions.js"

/**
 * Standalone script to purchase augmentations
 * Usage:
 *   run buyAugments.js              - Sell the stock portfolio, then purchase all affordable augmentations
 *   run buyAugments.js flux         - Purchase augmentations + top up with NeuroFlux
 *   run buyAugments.js dryrun       - Show what would be purchased without buying
 *   run buyAugments.js flux dryrun  - Show purchases + NeuroFlux (dry run)
 *   run buyAugments.js keepstocks   - Leave the stock portfolio alone (buy with home cash only)
 */
export async function main(ns: NS) {
  const args = ns.args.map((arg) => String(arg).toLowerCase())
  const buyFlux = args.includes("flux")
  const dryRun = args.includes("dryrun") || args.includes("dry")
  const keepStocks = args.includes("keepstocks")

  if (!dryRun && !keepStocks) {
    // Installing rebuilds the whole market and resets money, so shares are worthless the moment the
    // augmentations go in; selling first is the only way to turn them into augmentations instead.
    const { trades, stopped } = closeStockPositions(ns)
    if (trades.length > 0) {
      if (stopped > 0) ns.tprint(`Stopped ${stopped} running trader${stopped === 1 ? "" : "s"} first.`)
      ns.tprint(`Liquidated the stock portfolio: ${trades.join(", ")}`)
      ns.tprint(`Home cash after liquidation: ${ns.format.number(ns.getServerMoneyAvailable("home"))}`)
    }
  } else if (dryRun && !keepStocks && hasStockPositions(ns)) {
    ns.tprint("A real run would sell the stock portfolio first (keepstocks skips that).")
    ns.tprint("The plan below counts home cash only, so it understates what a real run can buy.")
  }

  await purchaseAugmentations(ns, buyFlux, dryRun)
}
