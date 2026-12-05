import type { StockTraderConfig } from "./config.js"

/**
 * Types shared by the backdrop worker, its bridge, and the dashboard that draws the result.
 * Kept apart from `simWorker.entry.ts` so importing them never pulls the worker code into a script.
 */

export interface SimJob {
  /** Updates to simulate per seed. */
  ticks: number
  seeds: number
  seedStream: number
  capital: number
  config: Partial<StockTraderConfig>
  bitNode: number
  ownedSf8: number
  marketData: boolean
  /** Hacking influence events per update per held company, as the bench's `--influence`. */
  influence: number
  /** Net worth is recorded every `sampleEvery` updates, plus the last one. */
  sampleEvery: number
}

export interface SimBand {
  ticks: number
  seeds: number
  /** Update index of each sample: 0, sampleEvery, ..., ticks. */
  at: number[]
  p10: number[]
  p50: number[]
  p90: number[]
  /** Share of runs that ended above their starting capital. */
  winRate: number
}
