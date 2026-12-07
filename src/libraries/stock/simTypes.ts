import type { StockTraderConfigsInput } from "./config.js"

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
  /** Both sets: a run without 4S switches to the with-4S set if it buys the API. */
  config: StockTraderConfigsInput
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
