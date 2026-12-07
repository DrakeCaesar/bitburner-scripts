/**
 * The strategy trades on *edge*: the expected price move per market update,
 *
 *   edge = (2 * forecast - 1) * volatility
 *
 * With 4S data the forecast is the probability that the next update is an up move
 * (`chc = (50 + otlkMag) / 100` in the game's processStockPrices), so `2 * forecast - 1` is the
 * sign bias of the move and `volatility` is its size. Their product is the per-update expected
 * return. See docs/stock-trader.md for how every field below was measured.
 *
 * The strategy keeps two complete sets of these settings, one per data source (`StockTraderConfigs`):
 * `with4S` trades on the published forecast, `no4S` on estimates from prices, and the trader switches
 * from the second to the first the update 4S becomes available. Two fields only mean anything
 * without 4S (`NO_4S_ONLY_KEYS`); everything else exists in both sets with its own value.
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
  /** Updates of price history used to estimate edge and volatility. Only used without 4S data. */
  historyTicks: number
  /**
   * Net worth at which the trader buys the 4S Market Data TIX API for itself (0 = never). Only used
   * without 4S data, obviously. The
   * purchase needs home cash, so anything held is sold in that update and the strategy re-enters
   * with real forecasts; the cost is one `getConstants().MarketDataTixApi4SCost` and the access
   * lasts the rest of the BitNode (an augmentation install keeps it, only a BitNode reset clears it).
   * Only read from the no-4S set. The default is 50e9: at 30e9 the fixed $25b price left too little
   * to compound (0.76x over 10h) - see section 11 of docs/stock-trader.md.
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
  /**
   * Cover a winning short once this share of its value is locked-up profit (0 = never). A short's
   * value is shares x (2 x entry - price) but only shares x price of it moves with the next update,
   * so as it wins its profit stops working; covering frees that cash for the allocation. With 4S
   * this only fires on the update a cycle is seen, when the survivors have the longest life ahead.
   */
  releverShortAt: number
  /** Skip orders smaller than this (commission is $100k per transaction). */
  minShares: number
  enableShorts: boolean
}

/** Which data the strategy trades on: the 4S forecast, or estimates from prices. */
export type StockDataMode = "with4S" | "no4S"

/** One complete set of settings per data source; the trader uses the one that matches. */
export interface StockTraderConfigs {
  with4S: StockTraderConfig
  no4S: StockTraderConfig
}

/** What callers pass: either set may be partial or missing, and missing fields take the defaults. */
export interface StockTraderConfigsInput {
  with4S?: Partial<StockTraderConfig>
  no4S?: Partial<StockTraderConfig>
}

/** Fields that only change anything without 4S data. The with-4S set carries them unused. */
export const NO_4S_ONLY_KEYS = [
  "historyTicks",
  "buy4sAtNetWorth",
] as const satisfies readonly (keyof StockTraderConfig)[]

const WITH_4S_DEFAULTS: StockTraderConfig = {
  moneyKeep: 0,
  // 1% of net worth: idle cash is the biggest drag on early growth. Against 10%, measured on 60 fresh
  // seeds from $250m over 24h: +0.10 log growth per 1000 updates with 4S (57/60 seeds), and part
  // of +0.13 without (58/60, with the no-4S changes below). Raise it, or set moneyKeep, to keep
  // more cash free for RAM, servers and augmentations while the trader runs.
  reserveFraction: 0.01,
  entryEdge: 0.0025,
  exitEdge: 0,
  // Only read by the no-4S set. 120 against 40: part of the +0.04 the no-4S entry/rotation change
  // measured (docs/stock-trader.md section 11).
  historyTicks: 120,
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
  // 16 rather than 8 since shorts are re-levered (releverShortAt): alone it changes nothing (+0.005),
  // together the pair measured +0.109 log growth per 1000 updates on 60 fresh seeds (56/60).
  rotationCostFactor: 16,
  impactScale: 1,
  idleEntryFraction: 0.6,
  idleExtraPositions: 8,
  idleMinOutlook: 10,
  varianceScale: 1,
  // Off by default: unmeasured at the time of writing (the docs' tail drawdowns are the case it
  // targets, but every other risk control measured so far cost more return than it saved).
  stopLossPct: 0,
  // A winning short's profit stops working (its stake shrinks as it wins), so cover it on a cycle
  // update once 15% of its value is locked-up profit and let the allocation re-place the cash. With
  // 4S: +0.081 alone, +0.109 with the rotation hurdle above (60 fresh seeds); 5-25% measure the same.
  releverShortAt: 0.15,
  minShares: 50,
  enableShorts: true,
}

export const DEFAULT_STOCK_TRADER_CONFIGS: StockTraderConfigs = {
  with4S: WITH_4S_DEFAULTS,
  // Without 4S the edge is an estimate that correlates ~0.55 with the real one, so it needs a
  // higher bar and a higher rotation hurdle: swapping on two noisy numbers mostly trades noise.
  // 0.005 / 32 (with 120 history updates) against the earlier 0.003 / 64 / 40: +0.037 log growth per
  // 1000 updates on 60 fresh seeds (43/60), found by the two-set tuner and confirmed outside it.
  // Re-levering shorts is off here: without 4S it measured +0.004 to +0.013, inside the noise.
  no4S: { ...WITH_4S_DEFAULTS, entryEdge: 0.005, rotationCostFactor: 32, releverShortAt: 0 },
}

function finiteOrDefault(value: unknown, fallback: number): number {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value))

/** Merge one partial set and fill any missing/stale fields from that mode's defaults. */
export function mergeStockTraderConfig(
  partial: Partial<StockTraderConfig> | undefined,
  mode: StockDataMode
): StockTraderConfig {
  const d = DEFAULT_STOCK_TRADER_CONFIGS[mode]
  const merged = { ...d, ...partial }
  return {
    moneyKeep: Math.max(0, finiteOrDefault(merged.moneyKeep, d.moneyKeep)),
    reserveFraction: clamp(finiteOrDefault(merged.reserveFraction, d.reserveFraction), 0, 0.5),
    entryEdge: finiteOrDefault(merged.entryEdge, d.entryEdge),
    exitEdge: finiteOrDefault(merged.exitEdge, d.exitEdge),
    historyTicks: Math.max(3, Math.round(finiteOrDefault(merged.historyTicks, d.historyTicks))),
    buy4sAtNetWorth: Math.max(0, finiteOrDefault(merged.buy4sAtNetWorth, d.buy4sAtNetWorth)),
    maxOpenPositions: Math.max(1, Math.round(finiteOrDefault(merged.maxOpenPositions, d.maxOpenPositions))),
    maxWeight: clamp(finiteOrDefault(merged.maxWeight, d.maxWeight), 0, 1),
    maxShareFraction: clamp(finiteOrDefault(merged.maxShareFraction, d.maxShareFraction), 0, 1),
    minNewWeight: clamp(finiteOrDefault(merged.minNewWeight, d.minNewWeight), 0, 1),
    slices: Math.max(1, Math.round(finiteOrDefault(merged.slices, d.slices))),
    rotationCostFactor: Math.max(0, finiteOrDefault(merged.rotationCostFactor, d.rotationCostFactor)),
    impactScale: Math.max(0, finiteOrDefault(merged.impactScale, d.impactScale)),
    idleEntryFraction: clamp(finiteOrDefault(merged.idleEntryFraction, d.idleEntryFraction), 0, 1),
    idleExtraPositions: Math.max(0, Math.round(finiteOrDefault(merged.idleExtraPositions, d.idleExtraPositions))),
    idleMinOutlook: Math.max(0, finiteOrDefault(merged.idleMinOutlook, d.idleMinOutlook)),
    varianceScale: Math.max(0, finiteOrDefault(merged.varianceScale, d.varianceScale)),
    stopLossPct: clamp(finiteOrDefault(merged.stopLossPct, d.stopLossPct), 0, 0.9),
    releverShortAt: clamp(finiteOrDefault(merged.releverShortAt, d.releverShortAt), 0, 0.95),
    minShares: Math.max(0, Math.round(finiteOrDefault(merged.minShares, d.minShares))),
    enableShorts: merged.enableShorts ?? d.enableShorts,
  }
}

/** Merge both sets. */
export function mergeStockTraderConfigs(input?: StockTraderConfigsInput): StockTraderConfigs {
  return {
    with4S: mergeStockTraderConfig(input?.with4S, "with4S"),
    no4S: mergeStockTraderConfig(input?.no4S, "no4S"),
  }
}

/** The same overrides applied to both sets, e.g. the script's money-keep and shorts arguments. */
export function bothSets(partial: Partial<StockTraderConfig>): StockTraderConfigsInput {
  return { with4S: { ...partial }, no4S: { ...partial } }
}
