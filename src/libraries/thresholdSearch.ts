/**
 * Hack-threshold search for a batch target: a log-space ternary search over the money-left fraction
 * that scores each candidate with the batch thread math and the RAM budget. Kept free of UI imports
 * so the batch simulator (bench/batch) runs the same search the scripts use.
 */

import { NS, Player, Server } from "@ns"
import {
  calculateBatchSteal,
  calculateGrowThreads,
  calculateHackThreads,
  calculateWeakThreads,
  growServerInstance,
  hackServerInstance,
  hackThreadsForThreshold,
  wkn1ServerInstance,
  wkn2ServerInstance,
} from "./batchCalculations.js"
import { calculateBatchTimings, capParallelBatches, predictCycleTime } from "./batchExecution.js"
import { DEFAULT_BATCH_OPTIONS, type BatchOptions } from "./batchOptions.js"

export interface ThresholdComparisonRow {
  threshold: number
  cycleTime: number
  moneyPerBatch: number
  moneyPerCycle: number
  moneyPerSecond: number
  batches: number
  batchRam: number
}

// Configuration constants for optimization fallback
// const MAX_BATCHES_FOR_SIMULATION = 1000
// const MAX_RAM_FOR_SIMULATION = Math.pow(2, 20) // 1,048,576 GB
/** Money-left fraction just above 0% (steal ~100%). */
const THRESHOLD_MIN = 1e-12
/** Money-left fraction just below 100% (steal ~0%). */
const THRESHOLD_MAX = 1 - 1e-12
const THRESHOLD_SEARCH_MAX_STEPS = 100
/** Ratio between neighbouring hack thread counts in the scan that follows the ternary search. */
const SCAN_GROWTH = 1.15
/** Thread counts tried around the scan's best point. */
const SCAN_REFINE_STEPS = 32

/** Keep thresholds in (0, 1) for formulas; only clamps numerical drift. */
function sanitizeThreshold(t: number): number {
  if (t <= 0) return THRESHOLD_MIN
  if (t >= 1) return THRESHOLD_MAX
  return t
}

/** Geometric midpoint in log-space between two money-left thresholds. */
function geometricMidThreshold(lo: number, hi: number): number {
  return sanitizeThreshold(Math.sqrt(lo * hi))
}

/** Ternary-search split points between lo and hi in log-space (1/3 and 2/3 along the ratio). */
function geometricTernarySplit(lo: number, hi: number): { m1: number; m2: number } {
  const ratio = hi / lo
  const m1 = sanitizeThreshold(lo * Math.pow(ratio, 1 / 3))
  const m2 = sanitizeThreshold(lo * Math.pow(ratio, 2 / 3))
  return { m1, m2 }
}

export interface AnalyzeServerThresholdsOptions {
  totalMaxRam: number
  nodeRamLimit: number
  myCores: number
  batchDelay: number
  nodes: string[]
  prepTime: number
  batchCycles: number
  player: Player
  hackScriptRam: number
  weakenScriptRam: number
  growScriptRam: number
  options?: BatchOptions
}

export interface ServerThresholdAnalysis {
  rows: ThresholdComparisonRow[]
  optimalThreshold: number
  bestMoneyPerSecond: number
  bestMoneyPerSecondPrepped: number
  bestBatchRam: number
  bestBatches: number
}

/** Find best hack threshold via log-space ternary search (~0% .. ~100% money left). */
export function analyzeServerThresholds(
  ns: NS,
  server: Server,
  analyzeOptions: AnalyzeServerThresholdsOptions
): ServerThresholdAnalysis {
  const {
    totalMaxRam,
    nodeRamLimit,
    myCores,
    batchDelay,
    prepTime,
    batchCycles,
    player,
    hackScriptRam,
    weakenScriptRam,
    growScriptRam,
    options = DEFAULT_BATCH_OPTIONS,
  } = analyzeOptions

  const moneyMax = server.moneyMax!
  const timings = calculateBatchTimings(ns, server, player, batchDelay, options.batchStrategy)

  const rows: ThresholdComparisonRow[] = []
  const rowByThreshold = new Map<string, ThresholdComparisonRow>()
  let optimalThreshold = THRESHOLD_MIN
  let bestMoneyPerSecond = 0
  let bestMoneyPerSecondPrepped = 0
  let bestBatchRam = 0
  let bestBatches = 0

  const evaluateThreshold = (testThreshold: number): ThresholdComparisonRow | null => {
    const key = testThreshold.toFixed(9)
    const cached = rowByThreshold.get(key)
    if (cached) return cached

    const { server: hackServer, player: hackPlayer } = hackServerInstance(server, player)
    // A threshold above `1 - hackPercent` needs less than one thread, so the batch would either steal
    // more than the row claims or run a 0-thread op the game refuses. Not a candidate at all.
    if (hackThreadsForThreshold(hackServer, hackPlayer, moneyMax, testThreshold, ns) < 1) return null
    const hackThreads = calculateHackThreads(hackServer, hackPlayer, moneyMax, testThreshold, ns)

    const { server: wkn1Server, player: wkn1Player } = wkn1ServerInstance(server, player, hackThreads, ns)
    const wkn1Threads = calculateWeakThreads(wkn1Server, wkn1Player, myCores, options)

    const { server: growServer, player: growPlayer } = growServerInstance(server, player, testThreshold)
    const growThreads = calculateGrowThreads(growServer, growPlayer, moneyMax, myCores, ns, options)

    const { server: wkn2Server, player: wkn2Player } = wkn2ServerInstance(server, player, growThreads, ns, myCores)
    const wkn2Threads = calculateWeakThreads(wkn2Server, wkn2Player, myCores, options)

    const totalBatchRam =
      hackScriptRam * hackThreads +
      weakenScriptRam * wkn1Threads +
      growScriptRam * growThreads +
      weakenScriptRam * wkn2Threads

    if (totalBatchRam > nodeRamLimit) return null

    const estimatedBatches = capParallelBatches(
      Math.floor((totalMaxRam / totalBatchRam) * options.ramThreshold),
      options.maxParallelBatches
    )
    const batches = estimatedBatches

    // if (estimatedBatches > MAX_BATCHES_FOR_SIMULATION || totalMaxRam > MAX_RAM_FOR_SIMULATION) {
    //   batches = estimatedBatches
    // } else {
    //   const testOperations: Array<{
    //     ram: number
    //     scriptPath: string
    //     args: unknown[]
    //     threads: number
    //     batchIndex: number
    //   }> = []
    //
    //   for (let b = 0; b < estimatedBatches; b++) {
    //     testOperations.push(
    //       { ram: hackScriptRam * hackThreads, scriptPath: "/hacking/hack.js", args: [], threads: hackThreads, batchIndex: b },
    //       { ram: weakenScriptRam * wkn1Threads, scriptPath: "/hacking/weaken.js", args: [], threads: wkn1Threads, batchIndex: b },
    //       { ram: growScriptRam * growThreads, scriptPath: "/hacking/grow.js", args: [], threads: growThreads, batchIndex: b },
    //       { ram: weakenScriptRam * wkn2Threads, scriptPath: "/hacking/weaken.js", args: [], threads: wkn2Threads, batchIndex: b }
    //     )
    //   }
    //
    //   batches = distributeBatchesAcrossNodes(ns, nodes, testOperations).completeBatches
    // }

    const moneyPerBatch = calculateBatchSteal(ns, server, player, hackThreads)
    const moneyPerCycle = moneyPerBatch * batches
    const cycleTime = predictCycleTime(timings, batches)

    const totalTime = prepTime + cycleTime * batchCycles
    const totalMoney = moneyPerCycle * batchCycles
    const batchRunTime = cycleTime * batchCycles
    const moneyPerSecond = totalTime > 0 ? (totalMoney / totalTime) * 1000 : 0
    const moneyPerSecondPrepped = batchRunTime > 0 ? (totalMoney / batchRunTime) * 1000 : 0

    const row: ThresholdComparisonRow = {
      threshold: testThreshold,
      cycleTime,
      moneyPerBatch,
      moneyPerCycle,
      moneyPerSecond,
      batches,
      batchRam: totalBatchRam,
    }
    rowByThreshold.set(key, row)
    rows.push(row)

    if (moneyPerSecond > bestMoneyPerSecond) {
      bestMoneyPerSecond = moneyPerSecond
      optimalThreshold = testThreshold
      bestBatchRam = totalBatchRam
      bestBatches = batches
    }

    if (moneyPerSecondPrepped > bestMoneyPerSecondPrepped) {
      bestMoneyPerSecondPrepped = moneyPerSecondPrepped
    }

    return row
  }

  const moneyPerSecondAt = (t: number): number => evaluateThreshold(t)?.moneyPerSecond ?? -1

  // Log-space ternary search from ~0% .. ~100% money left (steal ~100% .. ~0%).
  let lo = THRESHOLD_MIN
  let hi = THRESHOLD_MAX
  evaluateThreshold(lo)
  evaluateThreshold(hi)

  let evaluations = 2
  while (evaluations < THRESHOLD_SEARCH_MAX_STEPS && hi / lo > 1 + 1e-9) {
    const { m1, m2 } = geometricTernarySplit(lo, hi)
    if (m1 <= lo || m2 >= hi || m2 <= m1) break

    const mps1 = moneyPerSecondAt(m1)
    evaluations++
    const mps2 = moneyPerSecondAt(m2)
    evaluations++

    if (mps1 < 0 && mps2 < 0) {
      lo = m1
      if (hi / lo <= 1 + 1e-9) break
      continue
    }
    if (mps1 < 0) {
      lo = m1
      continue
    }
    if (mps2 < 0) {
      hi = m2
      continue
    }

    if (mps1 < mps2) lo = m1
    else hi = m2
  }

  // Final midpoint check when search stalls on an edge.
  if (evaluations < THRESHOLD_SEARCH_MAX_STEPS && hi / lo > 1 + 1e-9) {
    evaluateThreshold(geometricMidThreshold(lo, hi))
  }

  // The score is a sawtooth, not a hill: the batch count is a whole number, so every extra batch
  // that fits is a jump, and on a farm that fits only a handful the ternary search above settles on
  // a local peak — typically one batch that takes nearly everything, where twenty small ones cycle
  // several times as much money. So walk the hack thread count itself on a geometric grid (the
  // steal only moves in whole threads anyway), then every count around the best one found.
  const { server: scanServer, player: scanPlayer } = hackServerInstance(server, player)
  const hackPercent = ns.formulas.hacking.hackPercent(scanServer, scanPlayer)
  if (hackPercent > 0 && Number.isFinite(hackPercent)) {
    // A hair above the whole thread count, so flooring the exact count gives it back.
    const thresholdFor = (hackThreads: number) => sanitizeThreshold(1 - (hackThreads + 1e-6) * hackPercent)
    const maxHackThreads = Math.max(1, Math.floor(1 / hackPercent))
    let bestThreads = 0
    let bestScore = bestMoneyPerSecond
    const tryThreads = (hackThreads: number) => {
      const row = evaluateThreshold(thresholdFor(hackThreads))
      if (row && row.moneyPerSecond > bestScore) {
        bestScore = row.moneyPerSecond
        bestThreads = hackThreads
      }
    }
    for (let h = 1; h <= maxHackThreads; h = Math.max(h + 1, Math.ceil(h * SCAN_GROWTH))) tryThreads(h)
    if (bestThreads > 0) {
      const from = Math.max(1, Math.floor(bestThreads / SCAN_GROWTH))
      const to = Math.min(maxHackThreads, Math.ceil(bestThreads * SCAN_GROWTH))
      const stride = Math.max(1, Math.ceil((to - from) / SCAN_REFINE_STEPS))
      for (let h = from; h <= to; h += stride) tryThreads(h)
    }
  }

  rows.sort((a, b) => a.threshold - b.threshold)

  return {
    rows,
    optimalThreshold,
    bestMoneyPerSecond,
    bestMoneyPerSecondPrepped,
    bestBatchRam,
    bestBatches,
  }
}
