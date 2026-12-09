import { NS } from "@ns"
import { killOtherInstances } from "@/libraries/batchCalculations.js"
import { parseStockTraderArgs } from "@/libraries/stock/args.js"
import { mergeStockTraderConfigs } from "@/libraries/stock/config.js"
import { STOCK_TABS, renderStockTraderDashboard } from "@/libraries/stock/display.js"
import { planStockInfluence, publishStockInfluence } from "@/libraries/stock/influence.js"
import { SimBridge } from "@/libraries/stock/simBridge.js"
import type { SimJob } from "@/libraries/stock/simTypes.js"
import {
  collectTraderSnapshot,
  createStockTraderState,
  hasMarketData,
  hasRequiredStockAccess,
  runStockTradingTick,
} from "@/libraries/stock/trader.js"
import { hasAnyStockPosition, liquidateAllPositions } from "@/libraries/stock/positions.js"
import { createTabbedTailLog, openTailLog } from "@/libraries/scriptLogUiLayout.js"

/** Backdrop: how many simulated runs, and the first horizon. Each extension doubles it. */
const BACKDROP_SEEDS = 100
const BACKDROP_FIRST_TICKS = 250
/**
 * Stop doubling here: 4000 updates is 6.7 h of game time and ~34 s of worker CPU for 100 seeds
 * (measured: ~2.5 s at 250, ~8.6 s at 1000). Past it the live line simply runs past the band's end.
 */
const BACKDROP_MAX_TICKS = 4000
/** Samples per curve. ~80 keeps the SVG small however long the horizon gets. */
const BACKDROP_SAMPLES = 80

async function runLiquidateMode(ns: NS): Promise<void> {
  openTailLog(ns, "WSE Liquidate")
  const tabbedLog = createTabbedTailLog(STOCK_TABS)

  if (!hasAnyStockPosition(ns)) {
    ns.tprint("No stock positions to close.")
    return
  }
  // Nothing is held after this, so hack/grow workers should stop influencing stocks.
  publishStockInfluence(ns, null)

  let tickCount = 0
  const symbols = ns.stock.getSymbols()
  const sessionStartNetWorth =
    ns.getServerMoneyAvailable("home") +
    symbols.reduce((sum, sym) => {
      const [long, , short, avgShort] = ns.stock.getPosition(sym)
      const price = ns.stock.getPrice(sym)
      return sum + long * price + (short > 0 ? short * (2 * avgShort - price) : 0)
    }, 0)

  while (true) {
    try {
      const actions = liquidateAllPositions(ns)
      tickCount++

      const snapshot = collectTraderSnapshot(ns, mergeStockTraderConfigs(), sessionStartNetWorth, tickCount, actions)
      snapshot.configSummary = "LIQUIDATE — sell all longs, cover all shorts, then exit"
      await renderStockTraderDashboard(ns, tabbedLog, snapshot)

      if (!hasAnyStockPosition(ns)) {
        ns.tprint(`Liquidation complete. Home cash: $${ns.format.number(ns.getServerMoneyAvailable("home"))}`)
        return
      }

      await ns.stock.nextUpdate()
    } catch (err) {
      ns.clearLog()
      ns.print(`ERROR: ${String(err)}`)
      return
    }
  }
}

async function runTradeMode(ns: NS): Promise<void> {
  const { config } = parseStockTraderArgs(ns)
  openTailLog(ns, "WSE Trader")
  const tabbedLog = createTabbedTailLog(STOCK_TABS)
  const state = createStockTraderState()
  // A stale broadcast would keep workers pushing forecasts for positions this script no longer manages.
  ns.atExit(() => publishStockInfluence(ns, null))

  // Backdrop simulation runs in a Web Worker (0 game RAM, off the main thread). The Chart tab draws
  // its p10-p90 band behind the live session line; when the session outgrows the horizon, a longer
  // one replaces it.
  const sim = new SimBridge(ns)
  ns.atExit(() => sim.dispose())
  const simJob = (ticks: number, capital: number): SimJob => {
    const reset = ns.getResetInfo()
    const merged = mergeStockTraderConfigs(config)
    return {
      ticks,
      seeds: BACKDROP_SEEDS,
      seedStream: 1,
      capital,
      config: merged,
      bitNode: reset.currentNode,
      ownedSf8: reset.ownedSF.get(8) ?? 0,
      marketData: hasMarketData(ns),
      // The real rate depends on how much hacking lands on held companies; 0 is the honest floor.
      influence: 0,
      sampleEvery: Math.max(1, Math.ceil(ticks / BACKDROP_SAMPLES)),
    }
  }

  let sessionStartNetWorth = 0
  let tickCount = 0
  const netWorthHistory: number[] = []
  let nextHorizon = BACKDROP_FIRST_TICKS
  let lastUpdateAt = 0

  while (true) {
    try {
      await ns.stock.nextUpdate()

      if (tickCount === 0) {
        const symbols = ns.stock.getSymbols()
        sessionStartNetWorth =
          ns.getServerMoneyAvailable("home") +
          symbols.reduce((sum, sym) => {
            const [long, , short, avgShort] = ns.stock.getPosition(sym)
            const price = ns.stock.getPrice(sym)
            return sum + long * price + (short > 0 ? short * (2 * avgShort - price) : 0)
          }, 0)
      }

      const actions = runStockTradingTick(ns, config, state)
      tickCount++
      // Tell the batcher and its hack/grow workers which way to push each company (see influence.ts).
      // Bonus time shortens the updates, so the interval is measured rather than assumed.
      const now = Date.now()
      const updateMs = lastUpdateAt > 0 ? Math.min(6000, Math.max(1000, now - lastUpdateAt)) : 6000
      lastUpdateAt = now
      publishStockInfluence(ns, planStockInfluence(ns, config, state), updateMs)

      const snapshot = collectTraderSnapshot(ns, config, sessionStartNetWorth, tickCount, actions, state)
      netWorthHistory.push(snapshot.totalNetWorth)

      // First backdrop once there is a starting capital, then one that outgrows the session when the
      // line reaches the end of the current band.
      const horizon = sim.band?.ticks ?? 0
      if (
        sessionStartNetWorth > 0 &&
        !sim.busy &&
        (horizon === 0 || tickCount >= horizon) &&
        nextHorizon <= BACKDROP_MAX_TICKS
      ) {
        if (sim.start(simJob(nextHorizon, sessionStartNetWorth))) nextHorizon *= 2
      }
      snapshot.chart = { netWorth: netWorthHistory, band: sim.band, status: sim.status }

      await renderStockTraderDashboard(ns, tabbedLog, snapshot)
    } catch (err) {
      ns.clearLog()
      ns.print(`ERROR: ${String(err)}`)
      return
    }
  }
}

export async function main(ns: NS): Promise<void> {
  await killOtherInstances(ns)

  if (!hasRequiredStockAccess(ns)) {
    ns.tprint("Need TIX API access. Buy it from the WSE (5b) and run: run stockTrader.js")
    return
  }

  if (!hasMarketData(ns)) {
    const { config } = parseStockTraderArgs(ns)
    const autoBuy =
      config.no4S.buy4sAtNetWorth > 0
        ? `, and buys the 4S TIX API itself once net worth reaches $${ns.format.number(config.no4S.buy4sAtNetWorth)}`
        : ""
    ns.tprint(
      `No 4S Market Data TIX API: forecasts and volatilities are unavailable, ` +
        `so the edge is estimated from the price history and the market cycle${autoBuy}. ` +
        `Expect fewer, noisier trades than with 4S.`
    )
  }

  const { mode } = parseStockTraderArgs(ns)
  if (mode === "liquidate") {
    await runLiquidateMode(ns)
    return
  }

  await runTradeMode(ns)
}
