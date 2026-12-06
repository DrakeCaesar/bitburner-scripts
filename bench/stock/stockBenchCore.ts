/**
 * Stock trader benchmark core: runs the real strategy (src/libraries/stock/trader.ts) against
 * the local Bitburner market model (bench/stock/stockMarketModel.ts).
 *
 * Pure and environment-free so both the CLI (bench/stock/stockTraderBench.ts) and the GUI
 * (bench/stock/stockTraderViz.template.html) share it. Bundle with build/bundleStockViz.cjs.
 */

import type { NS } from "@ns"
import {
  DEFAULT_STOCK_TRADER_CONFIG,
  mergeStockTraderConfig,
  type StockTraderConfig,
} from "@/libraries/stock/config.js"
import {
  allocateWithImpact,
  cashReserve,
  createStockTraderState,
  estimateEdge,
  observeCycle,
  runStockTradingTick,
  type ImpactProfile,
} from "@/libraries/stock/trader.js"
import { STOCK_SERVERS } from "@/libraries/stock/influence.js"
import { createBlindCycleState, observeBlindCycle } from "@/libraries/stock/blindCycle.js"
import { createDerivedState, observeDerived } from "@/libraries/stock/derived.js"
import { parseStockTraderArgs } from "@/libraries/stock/args.js"

import {
  STOCK_MARKET_COMMISSION,
  StockMarketSim,
  createNsStub,
  mulberry32,
  randomSeeds,
  type SimTrade,
} from "./stockMarketModel.js"

// Re-exported so the GUI bundle gets the config defaults and money formatter.
export { DEFAULT_STOCK_TRADER_CONFIG, STOCK_TRADER_V5, STOCK_TRADER_V6 } from "@/libraries/stock/config.js"
export { formatNumber } from "./stockMarketModel.js"

export const DEFAULT_CAPITAL = 1e10
export const DEFAULT_TICKS = 3000
export const DEFAULT_SEED = 1337
export const SEED_STRIDE = 9973
export const MAX_GRID_COMBINATIONS = 500

export interface BenchOptions {
  seed: number
  capital: number
  ticks: number
  config: Partial<StockTraderConfig>
  bitNode: number
  ownedSf8: number
  /** Set false to model a player without the 4S Market Data TIX API (no forecasts, no volatilities). */
  marketData?: boolean
  /**
   * Hacking influence: expected `grow`/`hack` `{ stock: true }` events per update on the server of
   * every held company, each moving its second-order forecast 0.1 toward the held side. 0 = none.
   * The real rate depends on how much hacking targets those servers (libraries/stock/influence.ts).
   */
  influence?: number
}

export interface SymbolStats {
  symbol: string
  trades: number
  profit: number
  openShares: number
  openShortShares: number
}

export interface BenchResult {
  seed: number
  capital: number
  ticks: number
  finalCash: number
  finalPositionsValue: number
  finalNetWorth: number
  profit: number
  returnPct: number
  maxDrawdown: number
  maxDrawdownPct: number
  peakNetWorth: number
  buys: number
  sells: number
  shorts: number
  covers: number
  trades: number
  commissionPaid: number
  realizedProfit: number
  unrealizedProfit: number
  winRate: number | null
  avgHoldTicks: number | null
  exposureAvgPct: number
  flatTickPct: number
  avgOpenPositions: number
  /** Money the strategy spent on the 4S TIX API itself (0 when it did not buy it). */
  marketDataSpend: number
  perSymbol: SymbolStats[]
  equityCurve: number[]
}

export interface Aggregate {
  runs: number
  meanReturnPct: number
  medianReturnPct: number
  stdReturnPct: number
  minReturnPct: number
  maxReturnPct: number
  meanMaxDrawdownPct: number
  worstMaxDrawdownPct: number
  meanTrades: number
  meanCommission: number
  meanNetWorth: number
  /** Average share of net worth actually invested. Low values mean the share caps, not the rules, bound us. */
  meanExposurePct: number
  /** Average share of ticks holding nothing at all. */
  meanFlatTickPct: number
}

export interface StrategyHooks {
  setup?: (sim: StockMarketSim) => void
  tick: (sim: StockMarketSim) => void
}

export function average(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, v) => sum + v, 0) / values.length
}

export function median(values: readonly number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
}

export function stdDev(values: readonly number[]): number {
  if (values.length < 2) return 0
  const mean = average(values)
  return Math.sqrt(average(values.map((v) => (v - mean) ** 2)))
}

function holdTimeStats(trades: readonly SimTrade[]): number | null {
  const openTick = new Map<string, number>()
  const position = new Map<string, number>()
  const holds: number[] = []

  for (const trade of trades) {
    const key = `${trade.symbol}:${trade.side}`
    const before = position.get(key) ?? 0
    const delta = trade.kind === "buy" || trade.kind === "short" ? trade.shares : -trade.shares
    const after = before + delta

    if (before === 0 && after > 0) openTick.set(key, trade.tick)
    if (before > 0 && after === 0) {
      const opened = openTick.get(key)
      if (opened !== undefined) holds.push(trade.tick - opened)
      openTick.delete(key)
    }
    position.set(key, after)
  }

  return holds.length > 0 ? average(holds) : null
}

function unrealizedAtMark(sim: StockMarketSim): number {
  let total = 0
  for (const stock of sim.stocks) {
    if (stock.playerShares > 0) total += (stock.price - stock.playerAvgPx) * stock.playerShares
    if (stock.playerShortShares > 0) {
      total += (stock.playerAvgShortPx - stock.price) * stock.playerShortShares
    }
  }
  return total
}

/** Runs one strategy against a fresh market and collects performance metrics. */
export function runScenario(options: BenchOptions, createHooks: (sim: StockMarketSim) => StrategyHooks): BenchResult {
  const sim = new StockMarketSim({ seed: options.seed, cash: options.capital })
  const hooks = createHooks(sim)
  const equityCurve: number[] = []
  const exposures: number[] = []
  const openPositionCounts: number[] = []

  sim.updatePrices()
  hooks.setup?.(sim)

  let peak = Math.max(options.capital, sim.netWorth() + sim.marketDataSpend)
  let maxDrawdown = 0
  let maxDrawdownPct = 0
  let flatTicks = 0

  for (let i = 0; i < options.ticks; i++) {
    if (i > 0) sim.updatePrices()
    hooks.tick(sim)

    const netWorth = sim.netWorth()
    equityCurve.push(netWorth)
    // The 4S API is bought with cash but buys an asset, so it is marked at cost here: otherwise a
    // deliberate purchase reads as the deepest drawdown of the run.
    const wealth = netWorth + sim.marketDataSpend
    peak = Math.max(peak, wealth)
    const drawdown = peak - wealth
    if (drawdown > maxDrawdown) {
      maxDrawdown = drawdown
      maxDrawdownPct = peak > 0 ? drawdown / peak : 0
    }
    const positionsValue = sim.positionsValue()
    exposures.push(netWorth > 0 ? positionsValue / netWorth : 0)
    openPositionCounts.push(sim.stocks.filter((s) => s.playerShares > 0 || s.playerShortShares > 0).length)
    if (!sim.hasAnyPosition()) flatTicks++
  }

  const closingTrades = sim.trades.filter((t) => t.kind === "sell" || t.kind === "cover")
  const wins = closingTrades.filter((t) => t.realized > 0).length
  const finalNetWorth = sim.netWorth()
  const finalPositionsValue = sim.positionsValue()

  const perSymbol: SymbolStats[] = sim.stocks
    .map((stock) => {
      const stats = sim.symbolProfit(stock.symbol)
      return {
        symbol: stock.symbol,
        trades: stats.trades,
        profit: stats.profit,
        openShares: stock.playerShares,
        openShortShares: stock.playerShortShares,
      }
    })
    .sort((a, b) => b.profit - a.profit)

  return {
    seed: options.seed,
    capital: options.capital,
    ticks: options.ticks,
    finalCash: sim.cash,
    finalPositionsValue,
    finalNetWorth,
    profit: finalNetWorth - options.capital,
    returnPct: options.capital > 0 ? (finalNetWorth - options.capital) / options.capital : 0,
    maxDrawdown,
    maxDrawdownPct,
    peakNetWorth: peak,
    buys: sim.trades.filter((t) => t.kind === "buy").length,
    sells: sim.trades.filter((t) => t.kind === "sell").length,
    shorts: sim.trades.filter((t) => t.kind === "short").length,
    covers: sim.trades.filter((t) => t.kind === "cover").length,
    trades: sim.trades.length,
    commissionPaid: sim.trades.length * STOCK_MARKET_COMMISSION,
    realizedProfit: closingTrades.reduce((sum, t) => sum + t.realized, 0),
    unrealizedProfit: unrealizedAtMark(sim),
    winRate: closingTrades.length > 0 ? wins / closingTrades.length : null,
    avgHoldTicks: holdTimeStats(sim.trades),
    exposureAvgPct: average(exposures),
    flatTickPct: options.ticks > 0 ? flatTicks / options.ticks : 0,
    avgOpenPositions: average(openPositionCounts),
    marketDataSpend: sim.marketDataSpend,
    perSymbol,
    equityCurve,
  }
}

/** Runs src/libraries/stock/trader.ts against the market model, one call per stock update. */
export function runTraderScenario(options: BenchOptions): BenchResult {
  return runScenario(options, (sim) => {
    const ns = createNsStub(sim, {
      bitNode: options.bitNode,
      ownedSf8: options.ownedSf8,
      marketData: options.marketData,
    })
    const config = mergeStockTraderConfig(options.config)
    // Fresh state per run: the strategy learns prices and the market cycle from what it has seen.
    const state = createStockTraderState()
    const influence = Math.max(0, options.influence ?? 0)
    return {
      tick: () => {
        runStockTradingTick(ns as unknown as NS, config, state)
        if (influence > 0) applyInfluence(sim, influence)
      },
    }
  })
}

/** The expected effect of `events` stock-flagged hacks/grows per update on each held company's server. */
function applyInfluence(sim: StockMarketSim, events: number): void {
  for (const stock of sim.stocks) {
    const long = stock.playerShares > 0
    const short = stock.playerShortShares > 0
    if (long === short || !(STOCK_SERVERS[stock.symbol]?.length > 0)) continue
    stock.changeForecastForecast(stock.otlkMagForecast + (long ? 0.1 : -0.1) * events)
  }
}

/**
 * Buy-and-hold baseline: equal-weight long positions taken at the first update, then held.
 * `filtered` restricts picks to symbols the strategy would consider buyable (same edge threshold).
 */
export function runHoldBaseline(options: BenchOptions, filtered: boolean): BenchResult {
  const config = mergeStockTraderConfig(options.config)

  return runScenario(options, (sim) => ({
    setup: () => {
      let picks = sim.getSymbols()
      // With no 4S data there is no forecast to filter on, so this degrades to "hold all".
      if (filtered && options.marketData !== false) {
        picks = picks.filter((symbol) => {
          const stock = sim.getStock(symbol)
          return (2 * stock.getForecast() - 1) * stock.getVolatility() >= config.entryEdge
        })
        if (picks.length === 0) picks = sim.getSymbols()
      }

      const budget = Math.max(0, sim.cash - cashReserve(config, sim.cash))
      const budgetPerSymbol = budget / picks.length
      for (const symbol of picks) {
        const stock = sim.getStock(symbol)
        const maxShares = Math.floor(stock.maxShares * config.maxShareFraction)
        const shares = Math.min(
          maxShares,
          Math.floor((budgetPerSymbol - STOCK_MARKET_COMMISSION) / stock.getAskPrice())
        )
        if (shares >= 1) sim.buyLong(symbol, shares)
      }
    },
    tick: () => {
      /* hold */
    },
  }))
}

/**
 * How much of the market's available edge a run could in principle capture.
 *
 * Per update, a position of weight w in a symbol with edge e earns expected log growth w*e/2, so an
 * ideal trader with no costs that holds the four strongest edges at 25% each would grow by
 * `sum(top4 edges)/8` per update. That is the ceiling for any four-slot strategy. The gap to it is
 * not free: tracking the top four means following a set that changes many times per run, and each
 * change is a round trip at the symbol's spread. `trackingCostLog` prices that, on 1/positions of
 * the portfolio per swap, which is what makes the ceiling informative rather than aspirational.
 */
export interface HeadroomReport {
  ticks: number
  /** Log growth of the ideal frictionless four-slot trader. */
  top4Log: number
  /** Log growth of the ideal trader holding only the single strongest edge, full weight. */
  top1Log: number
  meanMaxEdge: number
  meanTop4Edge: number
  /** Times the top-four set changed: the round trips tracking it would need. */
  top4Changes: number
  meanSpread: number
  /** Spread paid to track the ideal, in log terms, turning over 1/positions each swap. */
  trackingCostLog: number
}

export function measureHeadroom(
  options: Pick<BenchOptions, "seed" | "ticks" | "capital" | "bitNode" | "ownedSf8">,
  positions = 4
): HeadroomReport {
  const sim = new StockMarketSim({ seed: options.seed, cash: options.capital })
  const slots = Math.max(1, Math.floor(positions))
  sim.updatePrices()
  let top4Log = 0
  let top1Log = 0
  let maxEdgeSum = 0
  let topSum = 0
  let spreadSum = 0
  let spreadCount = 0
  let changes = 0
  let previous = new Set<string>()
  for (let i = 0; i < options.ticks; i++) {
    if (i > 0) sim.updatePrices()
    const ranked = sim
      .getSymbols()
      .map((symbol) => {
        const stock = sim.getStock(symbol)
        const volatility = stock.getVolatility()
        return {
          symbol,
          spreadPerc: stock.spreadPerc,
          edge: volatility > 0 ? (2 * stock.getForecast() - 1) * volatility : 0,
        }
      })
      .sort((a, b) => Math.abs(b.edge) - Math.abs(a.edge))
    if (ranked.length === 0) continue
    const best = Math.abs(ranked[0].edge)
    const top = ranked.slice(0, slots)
    const topEdges = top.reduce((sum, entry) => sum + Math.abs(entry.edge), 0)
    // 100% at weight 1 earns edge/2; `slots` equal weights earn sum(edges)/(2*slots).
    top1Log += best / 2
    top4Log += topEdges / (2 * slots)
    maxEdgeSum += best
    topSum += topEdges
    for (const entry of top) {
      spreadSum += entry.spreadPerc / 100
      spreadCount++
    }
    const symbolsNow = new Set(top.map((entry) => entry.symbol))
    for (const symbol of symbolsNow) if (!previous.has(symbol)) changes++
    previous = symbolsNow
  }
  const meanSpread = spreadCount > 0 ? spreadSum / spreadCount : 0
  return {
    ticks: options.ticks,
    top4Log,
    top1Log,
    meanMaxEdge: maxEdgeSum / options.ticks,
    meanTop4Edge: topSum / options.ticks,
    top4Changes: changes,
    meanSpread,
    // A swap sells one slot and buys another, so 1/slots of the portfolio crosses the spread twice.
    trackingCostLog: Math.log(1 - Math.min(0.95, (changes * 2 * meanSpread) / slots)),
  }
}

/** Mean log growth of a set of runs, i.e. log of the geometric mean multiple. */
export function logGrowth(results: readonly BenchResult[]): number {
  if (results.length === 0) return 0
  let total = 0
  for (const result of results) {
    total += Math.log(Math.max(result.finalNetWorth, 1e-9) / Math.max(result.capital, 1))
  }
  return total / results.length
}

/** Seeds actually used by a `--seeds n` run starting at `seed`. */
export function seedsFor(seed: number, count: number): number[] {
  const seeds: number[] = []
  for (let i = 0; i < count; i++) seeds.push(seed + i * SEED_STRIDE)
  return seeds
}

/** Contiguous seeds from..from+count-1, i.e. the range a person expects from "first seed" + count. */
export function seedRange(from: number, count: number): number[] {
  const seeds: number[] = []
  for (let i = 0; i < count; i++) seeds.push(from + i)
  return seeds
}

export { randomSeeds }

export function aggregate(results: readonly BenchResult[]): Aggregate {
  const returns = results.map((r) => r.returnPct)
  const drawdowns = results.map((r) => r.maxDrawdownPct)
  return {
    runs: results.length,
    meanReturnPct: average(returns),
    medianReturnPct: median(returns),
    stdReturnPct: stdDev(returns),
    minReturnPct: returns.length > 0 ? Math.min(...returns) : 0,
    maxReturnPct: returns.length > 0 ? Math.max(...returns) : 0,
    meanMaxDrawdownPct: average(drawdowns),
    worstMaxDrawdownPct: drawdowns.length > 0 ? Math.max(...drawdowns) : 0,
    meanTrades: average(results.map((r) => r.trades)),
    meanCommission: average(results.map((r) => r.commissionPaid)),
    meanNetWorth: average(results.map((r) => r.finalNetWorth)),
    meanExposurePct: average(results.map((r) => r.exposureAvgPct)),
    meanFlatTickPct: average(results.map((r) => r.flatTickPct)),
  }
}

export interface PairedStats {
  runs: number
  wins: number
  geometricRatio: number
  lowRatio: number
  highRatio: number
  medianRatio: number
}

/**
 * Compare two strategies seed by seed. Both see the identical market on a given seed, so the
 * per-seed net-worth ratio is much less noisy than the difference between two means. Net worth is
 * multiplicative, so the summary is the geometric mean ratio with a 95% interval derived from the
 * spread of the log ratios.
 */
export function pairResults(current: readonly BenchResult[], baseline: readonly BenchResult[]): PairedStats | null {
  const bySeed = new Map(baseline.map((result) => [result.seed, result]))
  const ratios: number[] = []
  for (const result of current) {
    const other = bySeed.get(result.seed)
    if (!other || !(other.finalNetWorth > 0) || !(result.finalNetWorth > 0)) continue
    ratios.push(result.finalNetWorth / other.finalNetWorth)
  }
  if (ratios.length === 0) return null

  const logs = ratios.map((ratio) => Math.log(ratio))
  const meanLog = average(logs)
  const spread = logs.reduce((sum, value) => sum + (value - meanLog) ** 2, 0) / Math.max(1, logs.length - 1)
  const halfWidth = 1.96 * Math.sqrt(spread / logs.length)

  return {
    runs: ratios.length,
    wins: ratios.filter((ratio) => ratio > 1).length,
    geometricRatio: Math.exp(meanLog),
    lowRatio: Math.exp(meanLog - halfWidth),
    highRatio: Math.exp(meanLog + halfWidth),
    medianRatio: median(ratios),
  }
}

export interface CurveStats {
  runs: number
  /** Net worth per tick across seeds: the typical (median) run and its p10/p90 spread. */
  median: number[]
  low: number[]
  high: number[]
}

/**
 * Collapse several seeds' equity curves into one plottable shape. Wealth compounds, so the
 * median seed is the honest "typical" line: the arithmetic mean is dragged upward by a few
 * explosive runs (at 30k updates the mean return is 3x the median), and drawing seed 1 alone
 * says nothing about the other seeds. The p10/p90 band shows how much that spread matters.
 */
export function aggregateCurves(results: readonly BenchResult[]): CurveStats | null {
  const curves = results.map((result) => result.equityCurve).filter((curve) => curve.length > 0)
  if (curves.length === 0) return null
  const length = Math.min(...curves.map((curve) => curve.length))
  const medianCurve: number[] = []
  const low: number[] = []
  const high: number[] = []
  const column: number[] = []
  for (let i = 0; i < length; i++) {
    column.length = 0
    for (const curve of curves) column.push(curve[i])
    column.sort((a, b) => a - b)
    medianCurve.push(quantile(column, 0.5))
    low.push(quantile(column, 0.1))
    high.push(quantile(column, 0.9))
  }
  return { runs: curves.length, median: medianCurve, low, high }
}

/** Quantile of an already-sorted array, linearly interpolated between neighbours. */
function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 1) return sorted[0]
  const position = (sorted.length - 1) * q
  const lower = Math.floor(position)
  const upper = Math.ceil(position)
  return lower === upper ? sorted[lower] : sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower)
}

// The genetic search lives in its own module so the GA reads as a GA; both bundles pick it
// up from here, which is also what puts it on the GUI's `StockBench` global.
export {
  StockTuner,
  clampGenome,
  defaultsGenome,
  genomeConfig,
  genomeKey,
  pairedGain,
  randomGenome,
  scoreGenome,
  stockGeneSpecs,
  type GenomeScore,
  type PairedGain,
  type PendingGenome,
  type StockGeneKey,
  type StockGeneSpec,
  type StockGenome,
  type StockTunerOptions,
  type TuneGeneration,
  type TuneRow,
} from "./stockTuner.js"

/** Config keys that hold numbers, i.e. everything a grid sweep can vary. */
export const NUMERIC_CONFIG_KEYS = [
  "moneyKeep",
  "reserveFraction",
  "entryEdge",
  "exitEdge",
  "no4sEntryEdge",
  "historyTicks",
  "edgeConfidence",
  "buy4sAtNetWorth",
  "maxOpenPositions",
  "maxWeight",
  "maxShareFraction",
  "minNewWeight",
  "slices",
  "rotationCostFactor",
  "no4sRotationCostFactor",
  "impactScale",
  "varianceScale",
  "stopLossPct",
  "idleEntryFraction",
  "idleMinOutlook",
  "idleExtraPositions",
  "minShares",
] as const satisfies readonly (keyof StockTraderConfig)[]

/** Every combination of the numeric overrides, base config included. */
export function cartesianConfigs(
  base: Partial<StockTraderConfig>,
  grid: Partial<Record<(typeof NUMERIC_CONFIG_KEYS)[number], readonly number[]>>
): Partial<StockTraderConfig>[] {
  let combinations: Partial<StockTraderConfig>[] = [{ ...base }]
  for (const key of NUMERIC_CONFIG_KEYS) {
    const values = grid[key]
    if (!values || values.length === 0) continue
    const next: Partial<StockTraderConfig>[] = []
    for (const combo of combinations) {
      for (const value of values) next.push({ ...combo, [key]: value })
    }
    combinations = next
  }
  if (combinations.length > MAX_GRID_COMBINATIONS) {
    throw new Error(`grid has ${combinations.length} combinations; limit is ${MAX_GRID_COMBINATIONS}`)
  }
  return combinations
}

// ---------------------------------------------------------------------------
// Self-test: model invariants + game formula checks
// ---------------------------------------------------------------------------

export function runSelfTest(): string[] {
  const failures: string[] = []
  const check = (condition: boolean, message: string): void => {
    if (!condition) failures.push(message)
  }
  const close = (a: number, b: number, tolerance = 1e-6): boolean =>
    Math.abs(a - b) <= tolerance * Math.max(1, Math.abs(a), Math.abs(b))

  // Long round trip: buy pays ask + commission, sell returns bid - commission.
  {
    const sim = new StockMarketSim({ seed: 1, cash: 1e9 })
    const stock = sim.getStock("ECP")
    const ask = stock.getAskPrice()
    const bid = stock.getBidPrice()
    const before = sim.cash
    check(sim.buyLong("ECP", 100) > 0, "self-test: buyLong should fill")
    check(close(sim.cash, before - 100 * ask - STOCK_MARKET_COMMISSION), "self-test: long buy cost mismatch")
    check(close(stock.playerAvgPx, ask, 1e-9), "self-test: long average price should equal ask")
    const afterBuy = sim.cash
    sim.sellLong("ECP", 100)
    check(close(sim.cash, afterBuy + 100 * bid - STOCK_MARKET_COMMISSION), "self-test: long sell gain mismatch")
  }

  // Commission and spread make an instant round trip a loss.
  {
    const sim = new StockMarketSim({ seed: 2, cash: 1e9 })
    const before = sim.cash
    sim.buyLong("MGCP", 100)
    sim.sellLong("MGCP", 100)
    check(sim.cash < before, "self-test: instant long round trip should lose money")
  }

  // Short round trip: open at bid, cover at ask, pay two commissions.
  {
    const sim = new StockMarketSim({ seed: 3, cash: 1e9 })
    const stock = sim.getStock("FSIG")
    const ask = stock.getAskPrice()
    const bid = stock.getBidPrice()
    const before = sim.cash
    sim.openShort("FSIG", 100)
    check(close(stock.playerAvgShortPx, bid, 1e-9), "self-test: short average price should equal bid")
    sim.closeShort("FSIG", 100)
    const expectedLoss = 100 * (ask - bid) + 2 * STOCK_MARKET_COMMISSION
    check(
      close(before - sim.cash, expectedLoss, 1e-6),
      "self-test: short round trip loss should be spread + 2 commissions"
    )
  }

  // maxShares caps long + short combined.
  {
    const sim = new StockMarketSim({ seed: 4, cash: 1e15 })
    const stock = sim.getStock("CTK")
    check(sim.buyLong("CTK", stock.maxShares + 1) === 0, "self-test: oversize long should be rejected")
    check(stock.playerShares === 0, "self-test: rejected order must not change position")
    check(sim.buyLong("CTK", stock.maxShares) > 0, "self-test: buying maxShares should fill")
    check(sim.openShort("CTK", 1) === 0, "self-test: short must not exceed maxShares with long held")
  }

  // Large trades push forecast magnitude down, but it never goes below 5.
  {
    const sim = new StockMarketSim({ seed: 5, cash: 1e15 })
    const stock = sim.getStock("ECP")
    const otlkBefore = stock.otlkMag
    const forecastBefore = stock.getForecast()
    sim.buyLong("ECP", Math.floor(stock.maxShares * 0.9))
    check(stock.otlkMag <= otlkBefore, "self-test: buying should not increase |otlkMag|")
    check(stock.getForecast() <= forecastBefore, "self-test: buying should not increase forecast")
    check(stock.otlkMag >= 5, "self-test: otlkMag floor is 5")
  }

  // Long run: price and forecast stay in valid ranges.
  {
    const sim = new StockMarketSim({ seed: 6, cash: 0 })
    for (let i = 0; i < 5000; i++) sim.updatePrices()
    for (const stock of sim.stocks) {
      check(Number.isFinite(stock.price) && stock.price > 0, `self-test: ${stock.symbol} price not positive finite`)
      check(stock.otlkMag >= 0 && stock.otlkMag <= 50, `self-test: ${stock.symbol} otlkMag out of [0, 50]`)
      check(
        stock.otlkMagForecast >= 0 && stock.otlkMagForecast <= 100,
        `self-test: ${stock.symbol} otlkMagForecast out of [0, 100]`
      )
      const forecast = stock.getForecast()
      check(forecast > 0 && forecast < 1, `self-test: ${stock.symbol} forecast out of (0, 1)`)
    }
  }

  // v6: the derived estimator recovers the market's own state from prices alone.
  {
    const sim = new StockMarketSim({ seed: 7, cash: 0 })
    const derived = createDerivedState()
    const cycle = createBlindCycleState()
    const histories = new Map<string, number[]>(sim.stocks.map((s) => [s.symbol, []]))
    const derivedError: number[] = []
    const averageError: number[] = []
    const volatilityError: number[] = []
    let decisive = 0
    let right = 0
    for (let tick = 0; tick < 400; tick++) {
      sim.updatePrices()
      const prices = new Map(sim.stocks.map((s) => [s.symbol, s.price]))
      for (const stock of sim.stocks) histories.get(stock.symbol)?.push(stock.price)
      observeBlindCycle(cycle, prices)
      const edges = observeDerived(derived, prices, cycle.phase)
      if (tick < 200 || !edges) continue
      for (const stock of sim.stocks) {
        const estimate = edges.get(stock.symbol)
        if (estimate === undefined) continue
        const truth = (2 * stock.getForecast() - 1) * stock.getVolatility()
        const volatility = stock.getVolatility()
        derivedError.push((estimate - truth) / volatility)
        volatilityError.push((derived.volatility.get(stock.symbol) ?? 0) / volatility - 1)
        const average = estimateEdge(histories.get(stock.symbol) ?? [], 40)
        if (average !== null) averageError.push((average - truth) / volatility)
        if (Math.abs(truth) > 0.2 * volatility) {
          decisive++
          if (Math.sign(estimate) === Math.sign(truth)) right++
        }
      }
    }
    const rms = (values: number[]): number =>
      Math.sqrt(values.reduce((sum, value) => sum + value * value, 0) / Math.max(1, values.length))
    check(decisive > 0, "self-test: v6 produced no estimates")
    check(
      rms(volatilityError) < 0.1,
      `self-test: v6 volatility off by ${(100 * rms(volatilityError)).toFixed(1)}% (max 10%)`
    )
    check(
      rms(derivedError) < 0.7 * rms(averageError),
      `self-test: v6 edge rms ${rms(derivedError).toFixed(3)} should beat the moving average's ${rms(averageError).toFixed(3)} by 30%`
    )
    check(
      right / Math.max(1, decisive) > 0.85,
      `self-test: v6 edge sign right on ${((100 * right) / Math.max(1, decisive)).toFixed(1)}% of decisive updates (min 85%)`
    )
  }

  // The in-game switch: `run stockTrader.js <moneyKeep> <shorts> <v6>`. v5 ships; 1 turns v6 on.
  {
    const plain = parseStockTraderArgs({ args: [] } as unknown as NS).config
    const v6 = parseStockTraderArgs({ args: [0, 1, 1] } as unknown as NS).config
    const off = parseStockTraderArgs({ args: [0, 1, 0] } as unknown as NS).config
    check(!plain.outlookFilter && !plain.pooledVolatility && plain.edgeConfidence === 0, "self-test: v5 must ship")
    check(v6.outlookFilter && v6.pooledVolatility && v6.edgeConfidence > 0, "self-test: third arg 1 should turn v6 on")
    check(
      !off.outlookFilter && !off.pooledVolatility && off.edgeConfidence === 0,
      "self-test: third arg 0 should stay on v5"
    )
  }

  // The 4S TIX API is bought by the strategy itself at `buy4sAtNetWorth`, and only then.
  {
    const base: BenchOptions = {
      seed: 11,
      capital: 30e9,
      ticks: 400,
      config: { ...DEFAULT_STOCK_TRADER_CONFIG, buy4sAtNetWorth: 30e9 },
      bitNode: 8,
      ownedSf8: 3,
      marketData: false,
    }
    const buying = runTraderScenario(base)
    const never = runTraderScenario({ ...base, config: { ...base.config, buy4sAtNetWorth: 0 } })
    check(buying.marketDataSpend === 25e9, `self-test: should have paid 25b for 4S, paid ${buying.marketDataSpend}`)
    check(never.marketDataSpend === 0, "self-test: a zero threshold must never buy 4S")
    check(
      buying.finalNetWorth !== never.finalNetWorth,
      "self-test: buying 4S must change the run (it spends 25b, then trades on real forecasts)"
    )
    // Below the threshold nothing may be spent, whatever the horizon.
    const poor = runTraderScenario({ ...base, capital: 1e9 })
    check(poor.marketDataSpend === 0, "self-test: below the threshold nothing may be spent")
  }

  // Determinism: identical seed -> identical result.
  {
    const base: BenchOptions = {
      seed: 42,
      capital: 1e10,
      ticks: 400,
      config: DEFAULT_STOCK_TRADER_CONFIG,
      bitNode: 8,
      ownedSf8: 3,
    }
    const a = runTraderScenario(base)
    const b = runTraderScenario(base)
    check(a.finalNetWorth === b.finalNetWorth, "self-test: same seed must reproduce the same net worth")
    check(a.trades === b.trades, "self-test: same seed must reproduce the same trade count")
    check(a.trades > 0, "self-test: default strategy should place trades")

    const other = runTraderScenario({ ...base, seed: 43 })
    check(other.finalNetWorth !== a.finalNetWorth, "self-test: different seeds should diverge")
  }

  // The edge the strategy exploits: up-move frequency tracks the published forecast.
  {
    const sim = new StockMarketSim({ seed: 8, cash: 0 })
    const stock = sim.getStock("ECP")
    let upMoves = 0
    let forecastSum = 0
    const updates = 2000
    for (let i = 0; i < updates; i++) {
      const forecast = stock.getForecast()
      sim.updatePrices()
      forecastSum += forecast
      if (stock.price > stock.lastPrice) upMoves++
    }
    const upRate = upMoves / updates
    const avgForecast = forecastSum / updates
    check(
      Math.abs(upRate - avgForecast) < 0.03,
      `self-test: up-move rate ${upRate.toFixed(3)} should track average forecast ${avgForecast.toFixed(3)}`
    )
  }

  // Profit identity: net worth change equals the sum of per-symbol P/L.
  {
    const result = runTraderScenario({
      seed: 7,
      capital: 1e10,
      ticks: 300,
      config: DEFAULT_STOCK_TRADER_CONFIG,
      bitNode: 8,
      ownedSf8: 3,
    })
    const symbolSum = result.perSymbol.reduce((sum, s) => sum + s.profit, 0)
    check(close(symbolSum, result.profit, 1e-9), "self-test: per-symbol P/L should sum to total profit")
    check(close(result.finalCash + result.finalPositionsValue, result.finalNetWorth), "self-test: net worth identity")
  }

  // Strategy invariants: never more than maxOpenPositions open, and an unreachable edge gate blocks all trading.
  {
    const base: BenchOptions = {
      seed: 11,
      capital: 1e10,
      ticks: 300,
      config: { ...DEFAULT_STOCK_TRADER_CONFIG, maxOpenPositions: 3 },
      bitNode: 8,
      ownedSf8: 3,
    }
    const config = mergeStockTraderConfig(base.config)
    let maxOpen = 0
    const state = createStockTraderState()
    const result = runScenario(base, (sim) => {
      const ns = createNsStub(sim, { bitNode: base.bitNode, ownedSf8: base.ownedSf8 })
      return {
        tick: () => {
          runStockTradingTick(ns as unknown as NS, config, state)
          const open = sim.stocks.filter((s) => s.playerShares > 0 || s.playerShortShares > 0).length
          if (open > maxOpen) maxOpen = open
        },
      }
    })
    check(result.trades > 0, "self-test: the strategy should trade at $10b")
    check(
      maxOpen <= config.maxOpenPositions,
      `self-test: strategy held ${maxOpen} symbols, above maxOpenPositions ${config.maxOpenPositions}`
    )

    const blocked = runTraderScenario({
      ...base,
      config: { ...DEFAULT_STOCK_TRADER_CONFIG, entryEdge: 1 },
    })
    check(blocked.trades === 0, "self-test: an unreachable entry edge should block every trade")

    // Without 4S the strategy must work from price history alone and never touch the gated calls.
    const blind = runTraderScenario({ ...base, ticks: 600, marketData: false })
    check(blind.trades > 0, "self-test: the strategy should still trade without 4S data")
    const blindAgain = runTraderScenario({ ...base, ticks: 600, marketData: false })
    check(blind.finalNetWorth === blindAgain.finalNetWorth, "self-test: price-history estimation must be deterministic")
  }

  // The cycle inferred from forecasts matches the market's, and money a capped company cannot take
  // goes to the next one instead of staying idle.
  {
    const sim = new StockMarketSim({ seed: 21, cash: 1e10 })
    const state = createStockTraderState()
    let mismatches = 0
    let known = 0
    for (let tick = 0; tick < 400; tick++) {
      sim.updatePrices()
      const toCycle = observeCycle(state, new Map(sim.stocks.map((s) => [s.symbol, s.getForecast()])))
      if (toCycle === null) continue
      known++
      if (toCycle !== sim.ticksUntilCycle) mismatches++
    }
    check(known > 0 && mismatches === 0, `self-test: cycle tracking was wrong on ${mismatches}/${known} updates`)

    const profile = (symbol: string, outlook: number, capacity: number): ImpactProfile => ({
      symbol,
      side: "L",
      volatility: 0.01,
      outlook,
      impact: 0,
      held: 0,
      capacity,
      roundTrip: 0.002,
    })
    const plan = allocateWithImpact([profile("BEST", 20, 0.3), profile("NEXT", 10, 1)], 1, {
      slices: 20,
      maxWeight: 1,
      openSlots: 2,
    })
    check(
      close(plan.get("BEST") ?? 0, 0.3, 1e-9),
      "self-test: allocation should fill the best company up to its share cap"
    )
    check(
      close(plan.get("NEXT") ?? 0, 0.7, 1e-9),
      "self-test: allocation should spill what a capped company cannot hold"
    )
  }

  // Without 4S the cycle phase is found from prices alone: within 2 updates after 900 updates.
  {
    const sim = new StockMarketSim({ seed: 7, cash: 0 })
    const blind = createBlindCycleState()
    let boundary = -1
    for (let t = 0; t <= 900; t++) {
      const before = sim.ticksUntilCycle
      sim.updatePrices()
      // Return number t - 1 (0-based) is the first one made after this cycle.
      if (t > 0 && sim.ticksUntilCycle > before) boundary = (t - 1) % 75
      observeBlindCycle(blind, new Map(sim.stocks.map((s) => [s.symbol, s.price])))
    }
    const phase = blind.phase
    const error = phase === null ? Infinity : Math.min(Math.abs(phase - boundary), 75 - Math.abs(phase - boundary))
    check(error <= 2, `self-test: no-4S cycle phase ${phase} should be within 2 updates of ${boundary}`)
  }

  // Seeded RNG sanity: the market is always initialized and deterministic.
  {
    const a = new StockMarketSim({ seed: 99, cash: 0 })
    const b = new StockMarketSim({ seed: 99, cash: 0 })
    check(a.getSymbols().length === 33, "self-test: expected 33 symbols")
    for (const symbol of a.getSymbols()) {
      check(a.getStock(symbol).price === b.getStock(symbol).price, `self-test: ${symbol} price must be deterministic`)
    }
    check(mulberry32(1)() === mulberry32(1)(), "self-test: mulberry32 must be deterministic")

    for (const stock of a.stocks) {
      check(
        stock.maxShares > 0 && stock.maxShares % 1e5 === 0,
        `self-test: ${stock.symbol} maxShares should be a positive multiple of 1e5`
      )
      check(
        stock.cap >= stock.price * 1e3 && stock.cap <= stock.price * 25e3,
        `self-test: ${stock.symbol} cap should be 1e3x-25e3x the initial price`
      )
      check(
        stock.mv >= 0.3 && stock.mv <= 4.5 && stock.spreadPerc > 0 && stock.spreadPerc <= 2,
        `self-test: ${stock.symbol} volatility/spread out of metadata range`
      )
      check(
        stock.totalShares >= stock.maxShares && stock.maxShares > 0,
        `self-test: ${stock.symbol} maxShares should not exceed totalShares`
      )
    }
  }

  return failures
}
