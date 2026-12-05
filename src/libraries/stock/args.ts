import { NS } from "@ns"
import {
  mergeStockTraderConfig,
  STOCK_TRADER_V5,
  STOCK_TRADER_V6,
  type StockTraderConfig,
} from "@/libraries/stock/config.js"

export type StockTraderMode = "trade" | "liquidate"

const LIQUIDATE_ALIASES = new Set(["liquidate", "sell", "sellall", "exit", "close"])

export interface StockTraderRunOptions {
  mode: StockTraderMode
  config: StockTraderConfig
}

function isLiquidateArg(value: string): boolean {
  return LIQUIDATE_ALIASES.has(value.toLowerCase())
}

/**
 * Args:
 * - `liquidate` | `sell` | `sellall` | `exit` | `close` — sell all positions, then exit
 * - otherwise: `[moneyKeep]` `[enableShorts 0|1]` `[v6 0|1]` for normal trading. v5 ships; the
 *   third argument turns the v6 estimator on.
 */
export function parseStockTraderArgs(ns: NS): StockTraderRunOptions {
  const first = String(ns.args[0] ?? "").trim()
  if (first !== "" && isLiquidateArg(first)) {
    return { mode: "liquidate", config: mergeStockTraderConfig({}) }
  }

  const overrides: Partial<StockTraderConfig> = {}
  if (first !== "") {
    const keep = Number(first)
    if (Number.isFinite(keep) && keep >= 0) overrides.moneyKeep = keep
  }
  if (ns.args.length > 1 && ns.args[1] !== "") {
    const shorts = Number(ns.args[1])
    if (shorts === 0) overrides.enableShorts = false
    if (shorts === 1) overrides.enableShorts = true
  }
  if (ns.args.length > 2 && ns.args[2] !== "") {
    const derive = Number(ns.args[2])
    if (derive === 1) Object.assign(overrides, STOCK_TRADER_V6)
    if (derive === 0) Object.assign(overrides, STOCK_TRADER_V5)
  }
  return { mode: "trade", config: mergeStockTraderConfig(overrides) }
}
