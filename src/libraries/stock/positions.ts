import { NS } from "@ns"
import type { StockPositionSide } from "@/libraries/stock/types.js"

export const POS_LONG: StockPositionSide = "L"
export const POS_SHORT: StockPositionSide = "S"

export function hasAnyStockPosition(ns: NS): boolean {
  for (const sym of ns.stock.getSymbols()) {
    const [longShares, , shortShares] = ns.stock.getPosition(sym)
    if (longShares > 0 || shortShares > 0) return true
  }
  return false
}

/** Shares worth selling. False without TIX access, since the positions cannot even be read then. */
export function hasStockPositions(ns: NS): boolean {
  return ns.stock.hasTixApiAccess() && hasAnyStockPosition(ns)
}

/**
 * Cash the portfolio would fetch if it were sold now, net of commission and spread — 0 without TIX
 * access, where the positions cannot be read at all. Shorts count at what covering them pays out
 * (`getSaleGain` is `avgShortPx` plus the profit), which is the money the game actually credits.
 */
export function liquidatableStockValue(ns: NS): number {
  if (!ns.stock.hasTixApiAccess()) return 0
  let total = 0
  for (const sym of ns.stock.getSymbols()) {
    const [longShares, , shortShares] = ns.stock.getPosition(sym)
    if (longShares > 0) total += ns.stock.getSaleGain(sym, longShares, POS_LONG)
    if (shortShares > 0) total += ns.stock.getSaleGain(sym, shortShares, POS_SHORT)
  }
  return Math.max(0, total)
}

export function sell(
  ns: NS,
  symbol: string,
  shares: number,
  side: StockPositionSide,
  actions: string[],
  label: string
): void {
  if (shares < 1) return
  if (side === POS_LONG) ns.stock.sellStock(symbol, shares)
  else ns.stock.sellShort(symbol, shares)
  actions.push(`${label} ${symbol} x${shares}`)
}

/** Sell all longs and cover all shorts (one pass over every symbol). */
export function liquidateAllPositions(ns: NS): string[] {
  const actions: string[] = []
  for (const sym of ns.stock.getSymbols()) {
    const [longShares, , shortShares] = ns.stock.getPosition(sym)
    if (longShares > 0) sell(ns, sym, longShares, POS_LONG, actions, "SELL")
    if (shortShares > 0) sell(ns, sym, shortShares, POS_SHORT, actions, "COVER")
  }
  if (actions.length === 0) {
    actions.push(hasAnyStockPosition(ns) ? "(no trades this pass)" : "(flat — no positions)")
  }
  return actions
}

/** Kill every running copy of the trader, so nothing re-buys what is about to be sold. */
export function stopStockTrader(ns: NS): number {
  let killed = 0
  for (const host of ns.cloud.getServerNames().concat(["home"])) {
    for (const proc of ns.ps(host)) {
      if (proc.filename !== "stockTrader.js") continue
      ns.kill(proc.pid)
      killed++
    }
  }
  return killed
}

/**
 * Turn the portfolio into cash, for the one moment it is worth doing: right before augmentations
 * are bought.
 *
 * Installing calls `initStockMarket()`, which rebuilds every `Stock` — shares, average prices and
 * open orders vanish with no refund, and `money` is reset to $1,000 in the same pass. So selling
 * only pays off if the cash is spent on augmentations first, which is what `buyAugments` does next;
 * selling and then installing without buying recovers nothing. `trades` is empty when there is
 * either no TIX access or nothing held; `stopped` counts the trader processes killed first.
 */
export function closeStockPositions(ns: NS): { trades: string[]; stopped: number } {
  if (!hasStockPositions(ns)) return { trades: [], stopped: 0 }
  const stopped = stopStockTrader(ns)
  return { trades: liquidateAllPositions(ns), stopped }
}
