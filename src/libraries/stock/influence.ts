/**
 * Stock influence through hacking.
 *
 * `grow(host, { stock: true })` raises the second-order forecast of the company that owns `host` by
 * 0.1 with probability (money grown / max money), and `hack(host, { stock: true })` lowers it the
 * same way (bitburner-src PlayerInfluencing.ts). The forecast drifts toward that hidden target, so
 * growing the server of a company we are long on, or hacking one we are short on, pushes its
 * forecast our way — the opposite of what our own trading does to it.
 *
 * The trader publishes which way it wants every company server pushed (planStockInfluence); the
 * hack/grow workers in src/hacking read it (an inline copy of the check, because workers are copied
 * to other hosts without their imports) and set the flag only when it pushes that way. The batcher
 * reads the same message to choose which company servers to run its batches on
 * (influenceSchedule.ts). Without a message every flag stays off. Ports cost 0 GB and are global,
 * unlike files, which a worker on another host cannot read. The workers hardcode port 31: keep it in
 * sync with STOCK_INFLUENCE_PORT.
 * `ns.port.*` is the current port API; the flat `ns.peek`/`ns.writePort`/`ns.clearPort` are
 * deprecated in game.
 */

import { NS } from "@ns"
import { STOCK_INFLUENCE_PORT } from "@/libraries/ports.js"
import type { StockTraderConfigsInput } from "./config.js"
import { STOCK_SERVERS } from "./stockServers.js"
import {
  STOCK_TICKS_PER_CYCLE,
  activeStockConfig,
  estimateEdges,
  hasMarketData,
  type StockTraderState,
} from "./trader.js"

/** Side wanted per hostname: grow helps a long, hack helps a short. */
export type StockInfluence = Record<string, "long" | "short">

/**
 * Reserved key in the broadcast: servers whose forecast already sits at the wanted extreme, so the
 * batcher knows it only has to hold them there. Workers look up their target's hostname and compare
 * it with "long"/"short", so the extra key means nothing to them.
 */
export const STOCK_PINNED_KEY = "#pinned"

/** What the trader broadcasts: a side per company server, and which of them are already pinned. */
export interface StockInfluencePlan {
  sides: StockInfluence
  pinned: string[]
  /**
   * Updates until the market can next flip forecasts (every 75th update, each company with 45%
   * probability), once a flip has been seen; only with 4S. A cycle's workers fix their flag at
   * launch, so the batcher uses this to avoid launching a cycle that would land past the flip.
   */
  updatesToFlip?: number
}

/** Reserved key: when the market can next flip, as a `Date.now()` timestamp. */
export const STOCK_FLIP_AT_KEY = "#flipAt"
/** Milliseconds between stock updates without bonus time. */
const STOCK_UPDATE_MS = 6000

/**
 * How far the forecast must lean before an unheld company's push direction follows it. Inside the
 * band the previous direction is kept, so a forecast hovering around 50% is not pushed back and forth.
 */
const PIN_FORECAST_MARGIN = 0.03
/** A forecast this far from 50% only happens with the hidden target at its limit: the pin is in. */
const PINNED_FORECAST_DISTANCE = 0.4

/**
 * Which way to push every company that has a server, held or not.
 *
 * Held companies are pushed toward the held side, as before. The rest are pushed the way they already
 * lean: a forecast follows its hidden target, the target is what hack/grow moves, and once the target
 * sits at 0 or 100 the forecast stays near 5% or 95% for good. A market cycle that flips a company
 * mirrors forecast and target together, so following the forecast across the flip keeps the pin.
 * With 4S the lean is the forecast itself; without it, the sign of the edge estimated from prices.
 */
export function planStockInfluence(
  ns: NS,
  configs: StockTraderConfigsInput,
  state: StockTraderState
): StockInfluencePlan {
  const marketData = hasMarketData(ns)
  const symbols = ns.stock.getSymbols()
  const cfg = activeStockConfig(ns, configs)
  const edges = marketData ? null : estimateEdges(ns, cfg, state, symbols, false, false)
  const remembered = (state.influenceSides ??= new Map())
  const plan: StockInfluencePlan = { sides: {}, pinned: [] }

  for (const symbol of symbols) {
    const hosts = STOCK_SERVERS[symbol]
    if (!hosts || hosts.length === 0) continue
    const [longShares, , shortShares] = ns.stock.getPosition(symbol)
    let side = remembered.get(symbol) ?? "long"
    let pinned = false
    if (longShares > 0 !== shortShares > 0) {
      side = longShares > 0 ? "long" : "short"
    } else if (marketData) {
      const forecast = ns.stock.getForecast(symbol)
      if (forecast > 0.5 + PIN_FORECAST_MARGIN) side = "long"
      else if (forecast < 0.5 - PIN_FORECAST_MARGIN) side = "short"
    } else {
      const edge = edges?.get(symbol)
      if (edge !== undefined && edge > cfg.entryEdge) side = "long"
      else if (edge !== undefined && edge < -cfg.entryEdge) side = "short"
    }
    if (marketData) {
      const forecast = ns.stock.getForecast(symbol)
      pinned = side === "long" ? forecast >= 0.5 + PINNED_FORECAST_DISTANCE : forecast <= 0.5 - PINNED_FORECAST_DISTANCE
    }
    remembered.set(symbol, side)
    for (const host of hosts) {
      plan.sides[host] = side
      if (pinned) plan.pinned.push(host)
    }
  }
  // The trading tick has already counted this update (observeCycle), so this is the distance from
  // now. Without 4S the tick does not track forecasts and `lastCycleTick` stays null.
  if (marketData && state.lastCycleTick !== null) {
    const since = (state.tick - state.lastCycleTick) % STOCK_TICKS_PER_CYCLE
    plan.updatesToFlip = STOCK_TICKS_PER_CYCLE - since
  }
  return plan
}

/**
 * Replace the broadcast; a null plan tells workers to stop influencing anything. `updateMs` is the
 * time between stock updates as the caller measured it (bonus time shortens it).
 */
export function publishStockInfluence(ns: NS, plan: StockInfluencePlan | null, updateMs = STOCK_UPDATE_MS): void {
  ns.port.clear(STOCK_INFLUENCE_PORT)
  const message: Record<string, unknown> = { ...(plan?.sides ?? {}) }
  if (plan && plan.pinned.length > 0) message[STOCK_PINNED_KEY] = plan.pinned
  if (plan?.updatesToFlip !== undefined) message[STOCK_FLIP_AT_KEY] = Date.now() + plan.updatesToFlip * updateMs
  ns.port.write(STOCK_INFLUENCE_PORT, JSON.stringify(message))
}
