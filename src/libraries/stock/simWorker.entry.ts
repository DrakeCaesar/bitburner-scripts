/**
 * Backdrop simulation for the trader's Chart tab, bundled into `simWorker.js` by
 * `build/bundleStockSimWorker.cjs` and run as a Web Worker from a blob (the same mechanism as
 * `dnet/solvers/solverBridge.ts`).
 *
 * Why a worker: a Monte Carlo of ~100 runs x a few thousand updates is pure CPU, and Bitburner runs
 * a script's synchronous code on the main thread. Doing this inside the trader would stutter the
 * game and delay its own ticks. As a worker it costs 0 game RAM: the bundled script is read as text
 * and never exec'd.
 *
 * Protocol: `{ id, job }` in -> `{ id, progress }` while running -> `{ id, band }` (or `{ id, error }`).
 * The job carries everything a run needs, so the worker holds no state between jobs.
 */
import { mergeStockTraderConfigs } from "./config.js"
import { STOCK_SERVERS } from "./stockServers.js"
import { StockMarketSim, createNsStub, randomSeeds } from "./marketModel.js"
import type { SimBand, SimJob } from "./simTypes.js"
import { createStockTraderState, runStockTradingTick } from "./trader.js"

export type { SimBand, SimJob }

interface SimRequest {
  id: number
  job: SimJob
}

/** Linear-interpolated percentile of an already-sorted array. */
function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0
  const index = (sorted.length - 1) * p
  const low = Math.floor(index)
  const high = Math.ceil(index)
  if (low === high) return sorted[low]
  return sorted[low] + (sorted[high] - sorted[low]) * (index - low)
}

/** Same effect the bench models with `--influence`: one nudge per event, on held companies only. */
function applyInfluence(sim: StockMarketSim, events: number): void {
  if (!(events > 0)) return
  for (const stock of sim.stocks) {
    const long = stock.playerShares > 0
    const short = stock.playerShortShares > 0
    if (long === short || !(STOCK_SERVERS[stock.symbol]?.length > 0)) continue
    stock.changeForecastForecast(stock.otlkMagForecast + (long ? 0.1 : -0.1) * events)
  }
}

/** One seed: the real strategy against a fresh market, sampled every `sampleEvery` updates. */
function runOne(job: SimJob, seed: number, sampleEvery: number, ticks: number): number[] {
  const sim = new StockMarketSim({ seed, cash: job.capital })
  const ns = createNsStub(sim, {
    bitNode: job.bitNode,
    ownedSf8: job.ownedSf8,
    marketData: job.marketData,
  })
  const config = mergeStockTraderConfigs(job.config)
  const state = createStockTraderState()
  const samples: number[] = [job.capital]
  // Mirrors bench/stock/stockBenchCore.ts runScenario: one price update, then a tick per update.
  sim.updatePrices()
  for (let i = 0; i < ticks; i++) {
    if (i > 0) sim.updatePrices()
    runStockTradingTick(ns as never, config, state)
    applyInfluence(sim, job.influence)
    const update = i + 1
    if (update % sampleEvery === 0 || update === ticks) samples.push(sim.netWorth())
  }
  return samples
}

export function simulate(job: SimJob, onProgress?: (done: number, total: number) => void): SimBand {
  const ticks = Math.max(1, Math.floor(job.ticks))
  const sampleEvery = Math.max(1, Math.floor(job.sampleEvery))
  const seeds = randomSeeds(job.seedStream, Math.max(1, Math.floor(job.seeds)))

  const at: number[] = [0]
  for (let update = sampleEvery; update <= ticks; update += sampleEvery) at.push(update)
  if (at[at.length - 1] !== ticks) at.push(ticks)

  const perSeed: number[][] = []
  seeds.forEach((seed, index) => {
    perSeed.push(runOne(job, seed, sampleEvery, ticks))
    onProgress?.(index + 1, seeds.length)
  })

  const p10: number[] = []
  const p50: number[] = []
  const p90: number[] = []
  for (let sample = 0; sample < at.length; sample++) {
    const column = perSeed.map((run) => run[sample] ?? run[run.length - 1]).sort((a, b) => a - b)
    p10.push(percentile(column, 0.1))
    p50.push(percentile(column, 0.5))
    p90.push(percentile(column, 0.9))
  }
  const winners = perSeed.filter((run) => run[run.length - 1] > job.capital).length
  return { ticks, seeds: seeds.length, at, p10, p50, p90, winRate: winners / Math.max(1, perSeed.length) }
}

onmessage = (event: MessageEvent<SimRequest>): void => {
  const { id, job } = event.data
  try {
    const band = simulate(job, (done, total) => postMessage({ id, progress: { done, total } }))
    postMessage({ id, band })
  } catch (error) {
    postMessage({ id, error: String(error) })
  }
}
