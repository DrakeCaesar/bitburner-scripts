/**
 * The strategy trades on *edge*: the expected price move per market update,
 *
 *   edge = (2 * forecast - 1) * volatility
 *
 * With 4S data the forecast is the probability that the next update is an up move
 * (`chc = (50 + otlkMag) / 100` in the game's processStockPrices), so `2 * forecast - 1` is the
 * sign bias of the move and `volatility` is its size. Their product is the per-update expected
 * return. See docs/stock-trader.md for how every field below was measured.
 */
export interface StockTraderConfig {
  /** Cash never invested, in dollars. The reserve is the larger of this and `reserveFraction`. */
  moneyKeep: number
  /**
   * Cash never invested, as a share of net worth. It pays the flat $100k commission at any account
   * size and leaves cash for RAM, servers and augmentations while the trader runs.
   */
  reserveFraction: number
  /** Minimum |edge| for a company to receive money. */
  entryEdge: number
  /** Close a position once its |edge| falls to this (0 = when the expected move turns negative). */
  exitEdge: number
  /** Entry threshold used instead of entryEdge when there is no 4S data. */
  no4sEntryEdge: number
  /** Updates of price history used to estimate edge and volatility when there is no 4S data. */
  historyTicks: number
  /** Without 4S, find the market cycle from prices and track each company's sign across it. */
  no4sCycleAware: boolean
  /**
   * Without 4S, take volatility from the cross-section instead of each company's own history
   * (derived.ts): one update fixes the whole volatility vector up to a single shared scale,
   * because every company moves by `v * mv / 100` for the same `v`.
   */
  pooledVolatility: boolean
  /**
   * Without 4S, filter `otlkMag` from the direction bits instead of averaging returns (derived.ts):
   * the up move happens with probability `(50 +/- otlkMag) / 100` and `otlkMag` follows a known
   * multiplicative walk, so one bit per update tracks the market's own state variable.
   */
  outlookFilter: boolean
  /**
   * Shrink a derived edge towards zero by this many posterior standard deviations (0 = use the
   * posterior mean). Only meaningful with `outlookFilter`: it is what turns the filter's posterior
   * into a decision, so a company is bought for being probably-good rather than probably-lucky.
   */
  edgeConfidence: number
  /**
   * Net worth at which the trader buys the 4S Market Data TIX API for itself (0 = never). The
   * purchase needs home cash, so anything held is sold in that update and the strategy re-enters
   * with real forecasts; the cost is one `getConstants().MarketDataTixApi4SCost` and the access
   * lasts the rest of the BitNode (an augmentation install keeps it, only a BitNode reset clears it).
   * 30e9 is where the bench puts the break-even at a 3000-update horizon - see section 11 of
   * docs/stock-trader.md for the table.
   */
  buy4sAtNetWorth: number
  /** Most companies held at once. The allocation decides how many are worth it below this. */
  maxOpenPositions: number
  /** Most of net worth in one company. */
  maxWeight: number
  /** Fraction of getMaxShares() we allow ourselves to hold. */
  maxShareFraction: number
  /** Smallest share of net worth worth opening a new position for. */
  minNewWeight: number
  /** Investable cash is handed out in this many slices per update. */
  slices: number
  /** A swap must earn back this many of the candidate's round trips over the expected horizon. */
  rotationCostFactor: number
  /** Rotation hurdle used instead of rotationCostFactor when there is no 4S data. */
  no4sRotationCostFactor: number
  /** Scale on the modelled forecast impact of our own trades (0 ignores it). */
  impactScale: number
  /** Entry bar for cash that would otherwise sit idle, as a fraction of the entry bar (1 disables it). */
  idleEntryFraction: number
  /** Extra positions the idle-cash pass may open. */
  idleExtraPositions: number
  /** Minimum outlook (|forecast - 50%| * 100) for the idle-cash pass. */
  idleMinOutlook: number
  /** Weight on the variance drag of log growth in the allocation (0 ignores risk, 1 is log-optimal). */
  varianceScale: number
  /**
   * Close a position once the price has moved this fraction against its average entry (0 = off).
   * The one exit that does not look at the forecast: it fires exactly when the forecast was wrong.
   */
  stopLossPct: number
  /** Skip orders smaller than this (commission is $100k per transaction). */
  minShares: number
  enableShorts: boolean
}

export const DEFAULT_STOCK_TRADER_CONFIG: StockTraderConfig = {
  moneyKeep: 0,
  // 10% of net worth: cash to keep buying RAM, servers and augmentations while the trader runs, and
  // enough to pay the flat $100k commission at any size (1000 of them is $100m — 10% of a $1b
  // account). It costs return for that liquidity - measured below in docs/stock-trader.md section 4.
  reserveFraction: 0.1,
  entryEdge: 0.0025,
  exitEdge: 0,
  // Without 4S the edge is an estimate that correlates ~0.55 with the real one, so it needs a
  // higher bar and a much higher rotation hurdle: swapping on two noisy numbers mostly trades noise.
  no4sEntryEdge: 0.003,
  historyTicks: 40,
  no4sCycleAware: true,
  // v6, off by default: it is the better estimator (section 11 of docs/stock-trader.md) but it is
  // still on trial, so the shipped rules stay the ones everything before it was measured against.
  // `STOCK_TRADER_V6` / `--v6` / the third argument to stockTrader.js turn the three on.
  pooledVolatility: false,
  outlookFilter: false,
  edgeConfidence: 0,
  // Buy the 4S TIX API ourselves once the account can afford it. Measured break-even is ~29b at a
  // 3000-update horizon and ~26b at 10000; at the shortest horizon measured (1000 updates) 50b is
  // break-even, so this waits for 50b: that is the point where even a short run cannot lose, and
  // longer runs get 1.7x-2.8x. The purchase survives augment installs, only a BitNode reset clears it.
  buy4sAtNetWorth: 50e9,
  maxOpenPositions: 8,
  maxWeight: 1,
  maxShareFraction: 1,
  minNewWeight: 0.02,
  slices: 40,
  rotationCostFactor: 8,
  no4sRotationCostFactor: 64,
  impactScale: 1,
  idleEntryFraction: 0.6,
  idleExtraPositions: 8,
  idleMinOutlook: 10,
  varianceScale: 1,
  // Off by default: unmeasured at the time of writing (the docs' tail drawdowns are the case it
  // targets, but every other risk control measured so far cost more return than it saved).
  stopLossPct: 0,
  minShares: 50,
  enableShorts: true,
}

/**
 * v6: derive the estimate from what the market leaks instead of averaging prices, and use the
 * filter's own posterior confidence. NOT shipped: it is an option (`--v6`, third argument `1` to
 * stockTrader.js, the GUI's "Load v6"), charted next to the shipped v5 line on every benchmark run.
 *
 * Measured without 4S against the shipped v5 rules (paired, same seeds): 1.20x at $250m over 3000
 * updates (95% 1.07-1.35, 52/80 seeds) with mean drawdown 9.3% against 11.7%, and 1.14x at $10b
 * (1.06-1.23, 60/100) with the worst seed at 24.8% against 33.1%. The confidence shrink helps at
 * small capital and costs a little at large: `edgeConfidence 0` measured 1.19x at both.
 * See docs/stock-trader.md section 11.
 */
export const STOCK_TRADER_V6: Partial<StockTraderConfig> = {
  pooledVolatility: true,
  outlookFilter: true,
  edgeConfidence: 0.5,
}

/** The shipped estimator rules: the moving average plus the cycle-aware sign tracking, no v6. */
export const STOCK_TRADER_V5: Partial<StockTraderConfig> = {
  pooledVolatility: false,
  outlookFilter: false,
  edgeConfidence: 0,
}

function finiteOrDefault(value: unknown, fallback: number): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value))

/** Merge partial config and fill any missing/stale fields from defaults. */
export function mergeStockTraderConfig(partial?: Partial<StockTraderConfig>): StockTraderConfig {
  const d = DEFAULT_STOCK_TRADER_CONFIG
  const merged = { ...d, ...partial }
  return {
    moneyKeep: Math.max(0, finiteOrDefault(merged.moneyKeep, d.moneyKeep)),
    reserveFraction: clamp(finiteOrDefault(merged.reserveFraction, d.reserveFraction), 0, 0.5),
    entryEdge: finiteOrDefault(merged.entryEdge, d.entryEdge),
    exitEdge: finiteOrDefault(merged.exitEdge, d.exitEdge),
    no4sEntryEdge: finiteOrDefault(merged.no4sEntryEdge, d.no4sEntryEdge),
    historyTicks: Math.max(3, Math.round(finiteOrDefault(merged.historyTicks, d.historyTicks))),
    no4sCycleAware: merged.no4sCycleAware ?? d.no4sCycleAware,
    pooledVolatility: merged.pooledVolatility ?? d.pooledVolatility,
    outlookFilter: merged.outlookFilter ?? d.outlookFilter,
    edgeConfidence: Math.max(0, finiteOrDefault(merged.edgeConfidence, d.edgeConfidence)),
    buy4sAtNetWorth: Math.max(0, finiteOrDefault(merged.buy4sAtNetWorth, d.buy4sAtNetWorth)),
    maxOpenPositions: Math.max(1, Math.round(finiteOrDefault(merged.maxOpenPositions, d.maxOpenPositions))),
    maxWeight: clamp(finiteOrDefault(merged.maxWeight, d.maxWeight), 0, 1),
    maxShareFraction: clamp(finiteOrDefault(merged.maxShareFraction, d.maxShareFraction), 0, 1),
    minNewWeight: clamp(finiteOrDefault(merged.minNewWeight, d.minNewWeight), 0, 1),
    slices: Math.max(1, Math.round(finiteOrDefault(merged.slices, d.slices))),
    rotationCostFactor: Math.max(0, finiteOrDefault(merged.rotationCostFactor, d.rotationCostFactor)),
    no4sRotationCostFactor: Math.max(0, finiteOrDefault(merged.no4sRotationCostFactor, d.no4sRotationCostFactor)),
    impactScale: Math.max(0, finiteOrDefault(merged.impactScale, d.impactScale)),
    idleEntryFraction: clamp(finiteOrDefault(merged.idleEntryFraction, d.idleEntryFraction), 0, 1),
    idleExtraPositions: Math.max(0, Math.round(finiteOrDefault(merged.idleExtraPositions, d.idleExtraPositions))),
    idleMinOutlook: Math.max(0, finiteOrDefault(merged.idleMinOutlook, d.idleMinOutlook)),
    varianceScale: Math.max(0, finiteOrDefault(merged.varianceScale, d.varianceScale)),
    stopLossPct: clamp(finiteOrDefault(merged.stopLossPct, d.stopLossPct), 0, 0.9),
    minShares: Math.max(0, Math.round(finiteOrDefault(merged.minShares, d.minShares))),
    enableShorts: merged.enableShorts ?? d.enableShorts,
  }
}
