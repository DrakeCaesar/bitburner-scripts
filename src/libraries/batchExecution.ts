import { NS, Player, Server } from "@ns"
import {
  calculateBatchSteal,
  calculateGrowThreads,
  calculateHackThreads,
  calculateOperationXp,
  calculateWeakThreads,
  createKahanSum,
  growServerInstance,
  hackServerInstance,
  kahanAdd,
  updatePlayerWithKahanXp,
  wkn1ServerInstance,
  wkn2ServerInstance,
  wknServerInstance,
} from "./batchCalculations.js"
import { DEFAULT_BATCH_OPTIONS, type BatchOptions, type BatchStrategy } from "./batchOptions.js"
import { getEffectiveMaxRam } from "./ramUtils.js"
import type { LogFn } from "./logFn.js"
import { distributeBatchesAcrossNodes, type BatchOperation } from "./serverManagement.js"
import { BATCH_HACK_INCOME_PORT, HACK_INCOME_PORT_CAPACITY } from "./ports.js"

export { BATCH_HACK_INCOME_PORT, HACK_INCOME_PORT_CAPACITY }

/** Cap parallel HWGW batches to avoid browser OOM from too many ns.exec instances. */
export function capParallelBatches(
  batches: number,
  maxParallelBatches: number = DEFAULT_BATCH_OPTIONS.maxParallelBatches
): number {
  if (!Number.isFinite(maxParallelBatches)) return batches
  return Math.min(batches, maxParallelBatches)
}

const EMPTY_PORT_DATA = "NULL PORT DATA"

/** Drain at half the time needed to fill the port (50 writes × batch interval). */
export function getPortDrainIntervalMs(batchIntervalMs: number): number {
  return Math.max(1, Math.floor((batchIntervalMs * HACK_INCOME_PORT_CAPACITY) / 2))
}

export function clearHackIncomePort(ns: NS, port = BATCH_HACK_INCOME_PORT): void {
  ns.port.clear(port)
}

function parsePortMoney(raw: unknown): number {
  const value = Number(raw)
  return Number.isFinite(value) ? value : 0
}

export function drainHackIncomePort(ns: NS, port = BATCH_HACK_INCOME_PORT): { total: number; count: number } {
  return drainHackIncomePortHandle(ns.port.getHandle(port))
}

function drainHackIncomePortHandle(handle: ReturnType<NS["port"]["getHandle"]>): { total: number; count: number } {
  let total = 0
  let count = 0
  while (handle.peek() !== EMPTY_PORT_DATA) {
    const raw = handle.read()
    if (raw === EMPTY_PORT_DATA) break
    total += parsePortMoney(raw)
    count++
  }
  return { total, count }
}

export interface HackIncomeSample {
  total: number
  reports: number
}

/** Poll-drain until all hack reports are in (or the cycle process has ended). */
export async function collectHackIncomeWhileBatchRuns(
  ns: NS,
  expectedReports: number,
  batchIntervalMs: number,
  cycleStillRunning: () => boolean,
  port = BATCH_HACK_INCOME_PORT,
  onInterval?: () => void,
  whileAsleep?: (ms: number) => Promise<void>
): Promise<HackIncomeSample> {
  if (expectedReports <= 0) return { total: 0, reports: 0 }

  const drainIntervalMs = getPortDrainIntervalMs(batchIntervalMs)
  let total = 0
  let received = 0
  const sleep = whileAsleep ?? ((ms: number) => ns.sleep(ms))

  const pull = () => {
    const drained = drainHackIncomePort(ns, port)
    total += drained.total
    received += drained.count
  }

  pull()
  while (cycleStillRunning()) {
    onInterval?.()
    await sleep(drainIntervalMs)
    pull()
  }

  while (received < expectedReports) {
    await sleep(drainIntervalMs)
    const before = received
    pull()
    if (received === before) break
  }

  pull()
  return { total, reports: received }
}

export interface BatchHackingScripts {
  hack: string
  grow: string
  weaken: string
}

export function getBatchHackingScripts(debug: boolean): BatchHackingScripts {
  if (debug) {
    return {
      hack: "/hacking/hackDebug.js",
      grow: "/hacking/growDebug.js",
      weaken: "/hacking/weakenDebug.js",
    }
  }
  return {
    hack: "/hacking/hack.js",
    grow: "/hacking/grow.js",
    weaken: "/hacking/weaken.js",
  }
}

export interface BatchConfig {
  target: string
  server: Server
  player: Player
  hackThreshold: number
  batchDelay: number
  myCores: number
  nodes: string[]
  totalMaxRam: number
  ramThreshold: number
  nodeRamLimit: number
  options?: BatchOptions
  debug?: boolean
  logMessage?: LogFn
  /** Exec shareRam on idle worker RAM while waiting for the batch cycle to finish. */
  shareLeftoverRamWhileBatching?: boolean
  /** When set, used instead of ns.sleep while waiting for the batch cycle (e.g. tab resize polling). */
  whileAsleep?: (ms: number) => Promise<void>
  /** Skip port-based hack-income collection (faster, no per-hack $ tracking). */
  usePorts?: boolean
  /**
   * Launch the cycle and return without waiting for it; `lastPid` in the result is the process that
   * lands last. For callers that run several cycles at once from one event loop.
   */
  detach?: boolean
}

export function calculateBatchThreads(ns: NS, config: BatchConfig) {
  const {
    server,
    player,
    hackThreshold,
    myCores,
    nodeRamLimit,
    debug = false,
    options = DEFAULT_BATCH_OPTIONS,
  } = config
  const moneyMax = server.moneyMax!
  const scripts = getBatchHackingScripts(debug)

  const hackScriptRam = ns.getScriptRam(scripts.hack)
  const weakenScriptRam = ns.getScriptRam(scripts.weaken)
  const growScriptRam = ns.getScriptRam(scripts.grow)

  // Stealing less than one thread's worth cannot be expressed: `hackThreadsForThreshold` only reaches
  // 1 at `1 - hackPercent`, so that is the highest threshold worth trying. Past it a batch would run
  // one thread that steals `hackPercent` while the grow is sized for a smaller steal, and the target
  // drains a little more every cycle.
  const { server: refHackServer, player: refHackPlayer } = hackServerInstance(server, player)
  const maxThreshold = Math.max(0, 1 - ns.formulas.hacking.hackPercent(refHackServer, refHackPlayer))

  // Try progressively higher thresholds (steal less money) until operations fit in nodeRamLimit
  let actualThreshold = Math.min(hackThreshold, maxThreshold)
  const maxIterations = 1000 // Prevent infinite loops
  const hgw = options.batchStrategy === "hgw"

  for (let i = 0; i < maxIterations; i++) {
    const { server: hackServer, player: hackPlayer } = hackServerInstance(server, player)
    const hackThreads = calculateHackThreads(hackServer, hackPlayer, moneyMax, actualThreshold, ns)
    const hackSec = ns.hackAnalyzeSecurity(hackThreads, undefined)

    // HGW grows while the hack's security is still up, so the grow needs more threads for the same
    // money. HWGW's first weaken has already cleaned up by the time its grow lands.
    const { server: growServer, player: growPlayer } = growServerInstance(server, player, actualThreshold)
    if (hgw) growServer.hackDifficulty = growServer.minDifficulty! + hackSec
    const growThreads = calculateGrowThreads(growServer, growPlayer, moneyMax, myCores, ns, options)

    if (hgw) {
      const { server: wknServer, player: wknPlayer } = wknServerInstance(
        server,
        player,
        hackThreads,
        growThreads,
        ns,
        myCores
      )
      const wknThreads = calculateWeakThreads(wknServer, wknPlayer, myCores, options)
      const totalBatchRam = hackScriptRam * hackThreads + growScriptRam * growThreads + weakenScriptRam * wknThreads

      if (totalBatchRam <= nodeRamLimit) {
        return { hackThreads, wkn1Threads: 0, growThreads, wkn2Threads: 0, wknThreads, totalBatchRam, actualThreshold }
      }
    } else {
      const { server: wkn1Server, player: wkn1Player } = wkn1ServerInstance(server, player, hackThreads, ns)
      const wkn1Threads = calculateWeakThreads(wkn1Server, wkn1Player, myCores, options)

      const { server: wkn2Server, player: wkn2Player } = wkn2ServerInstance(server, player, growThreads, ns, myCores)
      const wkn2Threads = calculateWeakThreads(wkn2Server, wkn2Player, myCores, options)

      const totalBatchRam =
        hackScriptRam * hackThreads +
        weakenScriptRam * wkn1Threads +
        growScriptRam * growThreads +
        weakenScriptRam * wkn2Threads

      // Check if all operations fit in the smallest node
      if (totalBatchRam <= nodeRamLimit) {
        return { hackThreads, wkn1Threads, growThreads, wkn2Threads, wknThreads: 0, totalBatchRam, actualThreshold }
      }
    }

    // Increase threshold to steal less (move 50% closer to the highest expressible one)
    const remaining = maxThreshold - actualThreshold
    if (remaining < 0.00001) break // No room left to shrink the batch
    actualThreshold = actualThreshold + remaining * 0.5
  }

  // If we get here, even the smallest expressible batch (one hack thread) does not fit
  throw new Error(
    `Cannot find a hack threshold that fits in minimum node RAM (${nodeRamLimit} GB): even a batch with ` +
      `one hack thread needs more. Consider upgrading servers.`
  )
}

export interface BatchTimings {
  weakenTime: number
  hackTime: number
  growTime: number
  /** Operations per batch: 4 for HWGW, 3 for HGW. */
  operationsPerBatch: number
  hackAdditionalMsec: number
  growAdditionalMsec: number
  /** HWGW: the weaken that lands right after the hack, and the one after the grow. */
  wkn1AdditionalMsec: number
  wkn2AdditionalMsec: number
  /** HGW: the single weaken, landing after the grow. */
  wknAdditionalMsec: number
  effectiveBatchDelay: number
}

/**
 * Landing order and spacing. HWGW is hack, weaken, grow, weaken — four slots, so the first weaken
 * cleans up after the hack before the grow lands and the second cleans up after the grow. HGW is
 * hack, grow, weaken — three slots, the single weaken removing both increases at once.
 */
export function calculateBatchTimings(
  ns: NS,
  server: Server,
  player: Player,
  batchDelay: number,
  strategy: BatchStrategy = "hwgw"
): BatchTimings {
  const weakenTime = ns.formulas.hacking.weakenTime(server, player)
  const hackTime = ns.formulas.hacking.hackTime(server, player)
  const growTime = ns.formulas.hacking.growTime(server, player)
  const operationsPerBatch = strategy === "hgw" ? 3 : 4

  // Adjust batch delay if it is too large for the weaken time: the batch needs one delay per
  // operation, plus the trailing slack the collector relies on.
  const minWeakenTime = operationsPerBatch * batchDelay
  const effectiveBatchDelay =
    weakenTime < minWeakenTime ? Math.floor(weakenTime / (operationsPerBatch + 1)) : batchDelay

  const hackAdditionalMsec = Math.max(0, weakenTime - effectiveBatchDelay - hackTime)

  if (strategy === "hgw") {
    // hack -> grow -> weaken, one delay apart, the weaken last because it is the longest op.
    return {
      weakenTime,
      hackTime,
      growTime,
      operationsPerBatch,
      hackAdditionalMsec,
      growAdditionalMsec: Math.max(0, weakenTime - growTime),
      wkn1AdditionalMsec: 0,
      wkn2AdditionalMsec: 0,
      wknAdditionalMsec: effectiveBatchDelay,
      effectiveBatchDelay,
    }
  }

  // hack -> weaken1 -> grow -> weaken2, one delay apart.
  return {
    weakenTime,
    hackTime,
    growTime,
    operationsPerBatch,
    hackAdditionalMsec,
    growAdditionalMsec: Math.max(0, weakenTime + effectiveBatchDelay - growTime),
    wkn1AdditionalMsec: 0,
    wkn2AdditionalMsec: 2 * effectiveBatchDelay,
    wknAdditionalMsec: 0,
    effectiveBatchDelay,
  }
}

/** When the last operation of a cycle lands, relative to the first batch's start. */
export function predictCycleTime(timings: BatchTimings, batches: number): number {
  const lastLanding = timings.weakenTime + (timings.operationsPerBatch - 2) * timings.effectiveBatchDelay
  const lastBatchOffset = Math.max(0, batches - 1) * timings.operationsPerBatch * timings.effectiveBatchDelay
  return lastLanding + lastBatchOffset
}

export interface BatchExecutionResult {
  /** Batches the RAM-ratio estimate asked for, before placement trimmed it. */
  batches: number
  /** Batches that actually fit the nodes — how many the cycle ran. */
  completeBatches: number
  actualHackIncome: number
  /**
   * Hack reports read off the income port, and how many the placed batches should have sent. A cycle
   * that reports 0 income is only meaningful next to these: all reports arriving with 0 means the game
   * paid nothing (BitNode-8's `ScriptHackMoneyGain` is 0), while missing reports mean `hack.js` never
   * wrote — two very different problems that both used to look like "0.000".
   */
  hackReports: number
  expectedHackReports: number
  /**
   * What the placed batches' own hack threads should take (`calculateBatchSteal` per batch, summed).
   * `executeBatches` recomputes the hack threads of every batch against the predicted XP growth, so
   * this is exact where `moneyPerBatch x completeBatches` overstates the later batches — on a thin
   * batch (one or two hack threads) that is tens of percent.
   */
  predictedHackIncome: number
  /** The last process launched (it lands last); 0 when nothing ran or for a plan-only call. */
  lastPid?: number
}

export async function executeBatches(
  ns: NS,
  config: BatchConfig,
  threads: ReturnType<typeof calculateBatchThreads>,
  timings: ReturnType<typeof calculateBatchTimings>,
  batchLimit?: number,
  /**
   * Stop after placement: report what would run and what it would steal, without touching a node.
   * `planBatches` is the only caller that wants this.
   */
  planOnly = false
): Promise<BatchExecutionResult> {
  const {
    target,
    server,
    player,
    batchDelay,
    nodes,
    totalMaxRam,
    ramThreshold,
    myCores,
    logMessage,
    debug = false,
    shareLeftoverRamWhileBatching = false,
    whileAsleep,
    usePorts = true,
    detach = false,
    options = DEFAULT_BATCH_OPTIONS,
  } = config
  const log = logMessage ?? (() => {})
  const { totalBatchRam, actualThreshold } = threads
  const { hackAdditionalMsec, wkn1AdditionalMsec, growAdditionalMsec, wkn2AdditionalMsec, wknAdditionalMsec } = timings
  const { effectiveBatchDelay, operationsPerBatch } = timings
  const hgw = options.batchStrategy === "hgw"
  const scripts = getBatchHackingScripts(debug)

  const maxBatches = capParallelBatches(
    Math.floor((totalMaxRam / totalBatchRam) * ramThreshold),
    options.maxParallelBatches
  )
  const batches = batchLimit !== undefined ? Math.min(batchLimit, maxBatches) : maxBatches

  const hackScriptRam = ns.getScriptRam(scripts.hack)
  const weakenScriptRam = ns.getScriptRam(scripts.weaken)
  const growScriptRam = ns.getScriptRam(scripts.grow)

  // Warn if batch delay was adjusted
  if (effectiveBatchDelay !== batchDelay) {
    log(`WARNING: Batch delay adjusted from ${batchDelay}ms to ${effectiveBatchDelay}ms due to low weaken time`)
  }

  let currentPlayer = { ...player }
  const moneyMax = server.moneyMax!

  // Use Kahan summation to accumulate XP with minimal floating point error
  let xpKahan = createKahanSum(player.exp.hacking)

  // Pre-plan all operations for all batches
  const allOperations: BatchOperation[] = []
  /** What each batch's own hack threads should take; summed over the batches that get placed. */
  const batchSteals: number[] = []

  for (let batchCounter = 0; batchCounter < batches; batchCounter++) {
    const batchOffset = batchCounter * effectiveBatchDelay * operationsPerBatch

    // Calculate hack threads and XP with current player state (e.g., level 10)
    const { server: hackServer, player: hackPlayer } = hackServerInstance(server, currentPlayer)
    const hackThreads = calculateHackThreads(hackServer, hackPlayer, moneyMax, actualThreshold, ns)
    batchSteals.push(calculateBatchSteal(ns, hackServer, hackPlayer, hackThreads))
    const hackXp = calculateOperationXp(server, currentPlayer, hackThreads, ns)
    xpKahan = kahanAdd(xpKahan, hackXp)
    const playerAfterHack = updatePlayerWithKahanXp(currentPlayer, xpKahan, ns)

    // Calculate weaken1 threads and XP with player state after hack (e.g., level 11)
    const { server: wkn1Server, player: wkn1Player } = wkn1ServerInstance(server, playerAfterHack, hackThreads, ns)
    const wkn1Threads = hgw ? 0 : calculateWeakThreads(wkn1Server, wkn1Player, myCores, options)
    const wkn1Xp = hgw ? 0 : calculateOperationXp(server, playerAfterHack, wkn1Threads, ns)
    xpKahan = kahanAdd(xpKahan, wkn1Xp)
    const playerAfterWkn1 = updatePlayerWithKahanXp(currentPlayer, xpKahan, ns)

    // Calculate grow threads and XP with player state after weaken1 (e.g., level 12). HGW has no
    // first weaken, so the grow runs while the hack's security is still up.
    const { server: growServer, player: growPlayer } = growServerInstance(server, playerAfterWkn1, actualThreshold)
    if (hgw) growServer.hackDifficulty = growServer.minDifficulty! + ns.hackAnalyzeSecurity(hackThreads, undefined)
    const growThreads = calculateGrowThreads(growServer, growPlayer, moneyMax, myCores, ns, options)
    const growXp = calculateOperationXp(server, playerAfterWkn1, growThreads, ns)
    xpKahan = kahanAdd(xpKahan, growXp)
    const playerAfterGrow = updatePlayerWithKahanXp(currentPlayer, xpKahan, ns)

    // Calculate weaken2 threads and XP with player state after grow (e.g., level 13). HGW folds this
    // and the first weaken into one op that removes both increases.
    let wkn2Threads = 0
    let wknThreads = 0
    if (hgw) {
      const { server: wknServer, player: wknPlayer } = wknServerInstance(
        server,
        playerAfterGrow,
        hackThreads,
        growThreads,
        ns,
        myCores
      )
      wknThreads = calculateWeakThreads(wknServer, wknPlayer, myCores, options)
    } else {
      const { server: wkn2Server, player: wkn2Player } = wkn2ServerInstance(
        server,
        playerAfterGrow,
        growThreads,
        ns,
        myCores
      )
      wkn2Threads = calculateWeakThreads(wkn2Server, wkn2Player, myCores, options)
    }
    const finalWeakenThreads = hgw ? wknThreads : wkn2Threads
    const wkn2Xp = calculateOperationXp(server, playerAfterGrow, finalWeakenThreads, ns)
    xpKahan = kahanAdd(xpKahan, wkn2Xp)
    const playerAfterWkn2 = updatePlayerWithKahanXp(currentPlayer, xpKahan, ns)

    currentPlayer = playerAfterWkn2

    const hackTotalRam = hackThreads * hackScriptRam
    const wkn1TotalRam = wkn1Threads * weakenScriptRam
    const growTotalRam = growThreads * growScriptRam
    const wkn2TotalRam = (hgw ? wknThreads : wkn2Threads) * weakenScriptRam

    if (hgw) {
      // hack -> grow -> weaken, and the weaken is the one that has to cover the grow's security.
      allOperations.push(
        {
          ram: hackTotalRam,
          ramPerThread: hackScriptRam,
          scriptPath: scripts.hack,
          args: [
            target,
            hackAdditionalMsec + batchOffset,
            0,
            playerAfterHack.skills.hacking,
            playerAfterHack.exp.hacking,
            ...(usePorts ? [BATCH_HACK_INCOME_PORT] : []),
          ],
          threads: hackThreads,
          batchIndex: batchCounter,
          coreSensitive: false,
        },
        {
          ram: growTotalRam,
          ramPerThread: growScriptRam,
          scriptPath: scripts.grow,
          args: [
            target,
            growAdditionalMsec + batchOffset,
            0,
            playerAfterGrow.skills.hacking,
            playerAfterGrow.exp.hacking,
          ],
          threads: growThreads,
          batchIndex: batchCounter,
          coreSensitive: true,
          isGrow: true,
        },
        {
          ram: wkn2TotalRam,
          ramPerThread: weakenScriptRam,
          scriptPath: scripts.weaken,
          args: [
            target,
            wknAdditionalMsec + batchOffset,
            0,
            playerAfterWkn2.skills.hacking,
            playerAfterWkn2.exp.hacking,
          ],
          threads: wknThreads,
          batchIndex: batchCounter,
          coreSensitive: true,
          // Covers the hack's and the grow's security, so it follows the grow's placed count.
          coversGrow: true,
        }
      )
      continue
    }

    // Add all 4 operations for this batch to the operations array
    allOperations.push(
      {
        ram: hackTotalRam,
        ramPerThread: hackScriptRam,
        scriptPath: scripts.hack,
        args: [
          target,
          hackAdditionalMsec + batchOffset,
          0,
          playerAfterHack.skills.hacking,
          playerAfterHack.exp.hacking,
          ...(usePorts ? [BATCH_HACK_INCOME_PORT] : []),
        ],
        threads: hackThreads,
        batchIndex: batchCounter,
        // hackPercent has no cores term, so only grow and weaken scale with the runner's cores
        coreSensitive: false,
      },
      {
        ram: wkn1TotalRam,
        ramPerThread: weakenScriptRam,
        scriptPath: scripts.weaken,
        args: [
          target,
          wkn1AdditionalMsec + batchOffset,
          0,
          playerAfterWkn1.skills.hacking,
          playerAfterWkn1.exp.hacking,
        ],
        threads: wkn1Threads,
        batchIndex: batchCounter,
        coreSensitive: true,
      },
      {
        ram: growTotalRam,
        ramPerThread: growScriptRam,
        scriptPath: scripts.grow,
        args: [
          target,
          growAdditionalMsec + batchOffset,
          0,
          playerAfterGrow.skills.hacking,
          playerAfterGrow.exp.hacking,
        ],
        threads: growThreads,
        batchIndex: batchCounter,
        coreSensitive: true,
        isGrow: true,
      },
      {
        ram: wkn2TotalRam,
        ramPerThread: weakenScriptRam,
        scriptPath: scripts.weaken,
        args: [
          target,
          wkn2AdditionalMsec + batchOffset,
          0,
          playerAfterWkn2.skills.hacking,
          playerAfterWkn2.exp.hacking,
        ],
        threads: wkn2Threads,
        batchIndex: batchCounter,
        coreSensitive: true,
        coversGrow: true,
      }
    )
  }

  // Now distribute all operations across nodes using knapsack approach
  // This will fit as many COMPLETE batches as possible
  const { assignments, completeBatches } = distributeBatchesAcrossNodes(ns, nodes, allOperations, {
    refCores: myCores,
    perHost: options.threadPlacement === "perHost",
    operationsPerBatch,
    // Grow's security cost is per thread and not core-scaled, so a grow rescaled up for a weak host
    // needs a correspondingly larger weaken. Same sizing the plan uses, with the grow's real count
    // and — for HGW, where the single weaken also covers the hack — the batch's hack threads.
    weakenThreadsForGrow: (grownThreads, hackThreadsOfBatch) => {
      const sized = hgw
        ? wknServerInstance(server, player, hackThreadsOfBatch, grownThreads, ns, myCores)
        : wkn2ServerInstance(server, player, grownThreads, ns, myCores)
      return calculateWeakThreads(sized.server, sized.player, myCores, options)
    },
  })

  if (completeBatches < batches) {
    log(
      `INFO: Could only fit ${completeBatches} complete batches out of ${batches} requested (${assignments.length} operations)`
    )
  }

  // Only the batches that were actually placed contribute, and they are the first `completeBatches`
  // in planning order.
  const predictedHackIncome = batchSteals.slice(0, completeBatches).reduce((sum, steal) => sum + steal, 0)

  if (planOnly) {
    return {
      batches,
      completeBatches,
      actualHackIncome: 0,
      hackReports: 0,
      expectedHackReports: 0,
      predictedHackIncome,
    }
  }

  if (usePorts) {
    clearHackIncomePort(ns)
  }
  const expectedHackReports = usePorts ? assignments.filter((a) => a.operation.scriptPath === scripts.hack).length : 0

  // Execute all assigned operations
  let lastPid = 0
  for (let i = 0; i < assignments.length; i++) {
    const { node, operation } = assignments[i]
    const pid = ns.exec(operation.scriptPath, node, operation.threads, ...operation.args)
    if (i === assignments.length - 1) {
      lastPid = pid
    }
  }

  if (detach) {
    return {
      batches,
      completeBatches,
      actualHackIncome: 0,
      hackReports: 0,
      expectedHackReports,
      predictedHackIncome,
      lastPid,
    }
  }

  const cycleStillRunning = () => lastPid > 0 && ns.isRunning(lastPid)

  let actualHackIncome = 0
  let hackReports = 0
  if (lastPid > 0) {
    const shareLeftoverRam = shareLeftoverRamWhileBatching
      ? () => {
          const scriptPath = "libraries/shareRam.js"
          const scriptRam = ns.getScriptRam(scriptPath)
          for (const node of nodes) {
            if (!ns.hasRootAccess(node)) continue
            if (!ns.fileExists(scriptPath, node)) {
              ns.scp(scriptPath, node)
            }
            const availableRam = getEffectiveMaxRam(ns, node, options.homeReserveGb) - ns.getServerUsedRam(node)
            const threads = Math.floor(availableRam / scriptRam)
            if (threads > 0) {
              ns.exec(scriptPath, node, threads)
            }
          }
        }
      : undefined

    if (usePorts) {
      const batchIntervalMs = effectiveBatchDelay * operationsPerBatch
      const collected = await collectHackIncomeWhileBatchRuns(
        ns,
        expectedHackReports,
        batchIntervalMs,
        cycleStillRunning,
        BATCH_HACK_INCOME_PORT,
        shareLeftoverRam,
        whileAsleep
      )
      actualHackIncome = collected.total
      hackReports = collected.reports
    } else {
      // No ports: just wait for the last process to exit
      const sleep = whileAsleep ?? ((ms: number) => ns.sleep(ms))
      while (cycleStillRunning()) {
        shareLeftoverRam?.()
        await sleep(200)
      }
    }
  }

  // Only the batches that were actually placed contribute, and they are the first `completeBatches`
  // in planning order.
  return { batches, completeBatches, actualHackIncome, hackReports, expectedHackReports, predictedHackIncome }
}

/**
 * Dry run of `executeBatches`: how many batches really fit the nodes, and what their hack threads
 * would take. The pipeline plans from this instead of the RAM-ratio estimate so the cycle time and
 * money it reports are the ones it will run — the ratio assumes a batch of reference-core size, which
 * per-host sizing and node fragmentation both undercut (a farm planned for 142 batches runs 139).
 * Logging is silenced here; the real run reports the same numbers, including the "could only fit"
 * line if RAM moved in between.
 */
export async function planBatches(
  ns: NS,
  config: BatchConfig,
  threads: ReturnType<typeof calculateBatchThreads>,
  timings: ReturnType<typeof calculateBatchTimings>,
  batchLimit?: number
): Promise<BatchExecutionResult> {
  return executeBatches(ns, { ...config, logMessage: undefined }, threads, timings, batchLimit, true)
}
