import { NS } from "@ns"
import {
  bothSets,
  mergeStockTraderConfigs,
  type StockTraderConfig,
  type StockTraderConfigs,
} from "@/libraries/stock/config.js"

export type StockTraderMode = "trade" | "liquidate"

const LIQUIDATE_ALIASES = new Set(["liquidate", "sell", "sellall", "exit", "close"])

export interface StockTraderRunOptions {
  mode: StockTraderMode
  config: StockTraderConfigs
}

function isLiquidateArg(value: string): boolean {
  return LIQUIDATE_ALIASES.has(value.toLowerCase())
}

/**
 * Args:
 * - `liquidate` | `sell` | `sellall` | `exit` | `close` — sell all positions, then exit
 * - otherwise: `[moneyKeep]` `[enableShorts 0|1]` for normal trading
 */
export function parseStockTraderArgs(ns: NS): StockTraderRunOptions {
  const first = String(ns.args[0] ?? "").trim()
  if (first !== "" && isLiquidateArg(first)) {
    return { mode: "liquidate", config: mergeStockTraderConfigs() }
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
  // The arguments are the account's policy, not a strategy choice, so they apply to both sets.
  return { mode: "trade", config: mergeStockTraderConfigs(bothSets(overrides)) }
}
