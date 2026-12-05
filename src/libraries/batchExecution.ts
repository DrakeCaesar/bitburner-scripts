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
} from "./batchCalculations.js"
import { DEFAULT_BATCH_OPTIONS, type BatchOptions } from "./batchOptions.js"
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
  return Math.max(1, Math.floor(batchIntervalMs * HACK_INCOME_PORT_CAPACITY / 2))
}

export function clearHackIncomePort(ns: NS, port = BATCH_HACK_INCOME_PORT): void {
  ns.clearPort(port)
}

function parsePortMoney(raw: unknown): number {
  const value = Number(raw)
  return Number.isFinite(value) ? value : 0
}

export function drainHackIncomePort(
  ns: NS,
  port = BATCH_HACK_INCOME_PORT
): { total: number; count: number } {
  return drainHackIncomePortHandle(ns.getPortHandle(port))
}

function drainHackIncomePortHandle(handle: ReturnType<NS["getPortHandle"]>): { total: number; count: number } {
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

/** Poll-drain until all hack reports are in (or the cycle process has ended). */
export async function collectHackIncomeWhileBatchRuns(
  ns: NS,
  expectedReports: number,
  batchIntervalMs: number,
  cycleStillRunning: () => boolean,
  port = BATCH_HACK_INCOME_PORT,
  onInterval?: () => void,
  whileAsleep?: (ms: number) => Promise<void>
): Promise<number> {
  if (expectedReports <= 0) return 0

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
  return total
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
}

export function calculateBatchThreads(ns: NS, config: BatchConfig) {
  const { server, player, hackThreshold, myCores, nodeRamLimit, debug = false, options = DEFAULT_BATCH_OPTIONS } = config
  const moneyMax = server.moneyMax!
  const scripts = getBatchHackingScripts(debug)

  const hackScriptRam = ns.getScriptRam(scripts.hack)
  const weakenScriptRam = ns.getScriptRam(scripts.weaken)
  const growScriptRam = ns.getScriptRam(scripts.grow)

  // Try progressively higher thresholds (steal less money) until operations fit in nodeRamLimit
  let actualThreshold = hackThreshold
  const maxIterations = 1000 // Prevent infinite loops

  for (let i = 0; i < maxIterations; i++) {
    const { server: hackServer, player: hackPlayer } = hackServerInstance(server, player)
    const hackThreads = calculateHackThreads(hackServer, hackPlayer, moneyMax, actualThreshold, ns)

    const { server: wkn1Server, player: wkn1Player } = wkn1ServerInstance(server, player, hackThreads, ns)
    const wkn1Threads = calculateWeakThreads(wkn1Server, wkn1Player, myCores, options)

    const { server: growServer, player: growPlayer } = growServerInstance(server, player, actualThreshold)
    const growThreads = calculateGrowThreads(growServer, growPlayer, moneyMax, myCores, ns, options)

    const { server: wkn2Server, player: wkn2Player } = wkn2ServerInstance(server, player, growThreads, ns, myCores)
    const wkn2Threads = calculateWeakThreads(wkn2Server, wkn2Player, myCores, options)

    const hackServerRam = hackScriptRam * hackThreads
    const wkn1ServerRam = weakenScriptRam * wkn1Threads
    const growServerRam = growScriptRam * growThreads
    const wkn2ServerRam = weakenScriptRam * wkn2Threads

    const maxOperationRam = hackServerRam + wkn1ServerRam + growServerRam + wkn2ServerRam
    // const maxOperationRam = Math.max(hackServerRam, wkn1ServerRam, growServerRam, wkn2ServerRam)
    // Check if all operations fit in the smallest node
    if (maxOperationRam <= nodeRamLimit) {
      const totalBatchRam = hackServerRam + wkn1ServerRam + growServerRam + wkn2ServerRam
      return {
        hackThreads,
        wkn1Threads,
        growThreads,
        wkn2Threads,
        totalBatchRam,
        actualThreshold,
      }
    }

    // Increase threshold to steal less (move 50% closer to 1)
    const remaining = 1 - actualThreshold
    if (remaining < 0.00001) break // Stop if we're extremely close to 1
    actualThreshold = actualThreshold + remaining * 0.5
  }

  // If we get here, even threshold very close to 1 doesn't fit
  throw new Error(
    `Cannot find a hack threshold that fits in minimum node RAM (${nodeRamLimit} GB). Consider upgrading servers.`
  )
}

export function calculateBatchTimings(ns: NS, server: Server, player: Player, batchDelay: number) {
  const weakenTime = ns.formulas.hacking.weakenTime(server, player)
  const hackTime = ns.formulas.hacking.hackTime(server, player)
  const growTime = ns.formulas.hacking.growTime(server, player)

  // Adjust batch delay if it's too large for the weaken time
  // We need at least 4 * batchDelay for all operations to fit
  const minWeakenTime = 4 * batchDelay
  const effectiveBatchDelay = weakenTime < minWeakenTime ? Math.floor(weakenTime / 5) : batchDelay

  // Calculate additional delays to ensure proper timing
  // Operations should finish in order: Hack -> Weaken1 -> Grow -> Weaken2
  const hackAdditionalMsec = Math.max(0, weakenTime - effectiveBatchDelay - hackTime)
  const wkn1AdditionalMsec = 0
  const growAdditionalMsec = Math.max(0, weakenTime + effectiveBatchDelay - growTime)
  const wkn2AdditionalMsec = 2 * effectiveBatchDelay

  return {
    weakenTime,
    hackTime,
    growTime,
    hackAdditionalMsec,
    wkn1AdditionalMsec,
    growAdditionalMsec,
    wkn2AdditionalMsec,
    effectiveBatchDelay,
  }
}

export interface BatchExecutionResult {
  completeBatches: number
  actualHackIncome: number
  /**
   * What the placed batches' own hack threads should take (`calculateBatchSteal` per batch, summed).
   * `executeBatches` recomputes the hack threads of every batch against the predicted XP growth, so
   * with `scoreThreadFloor` this is exact where `moneyPerBatch x completeBatches` overstates the
   * later batches — on a thin batch (one or two hack threads) that is tens of percent.
   */
  predictedHackIncome: number
}

export async function executeBatches(
  ns: NS,
  config: BatchConfig,
  threads: ReturnType<typeof calculateBatchThreads>,
  timings: ReturnType<typeof calculateBatchTimings>,
  batchLimit?: number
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
    options = DEFAULT_BATCH_OPTIONS,
  } = config
  const log = logMessage ?? (() => {})
  const { totalBatchRam, actualThreshold } = threads
  const { hackAdditionalMsec, wkn1AdditionalMsec, growAdditionalMsec, wkn2AdditionalMsec, effectiveBatchDelay } =
    timings
  const scripts = getBatchHackingScripts(debug)

  const maxBatches = capParallelBatches(Math.floor((totalMaxRam / totalBatchRam) * ramThreshold), options.maxParallelBatches)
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
    const batchOffset = batchCounter * effectiveBatchDelay * 4

    // Calculate hack threads and XP with current player state (e.g., level 10)
    const { server: hackServer, player: hackPlayer } = hackServerInstance(server, currentPlayer)
    const hackThreads = calculateHackThreads(hackServer, hackPlayer, moneyMax, actualThreshold, ns)
    batchSteals.push(calculateBatchSteal(ns, hackServer, hackPlayer, hackThreads, actualThreshold, options))
    const hackXp = calculateOperationXp(server, currentPlayer, hackThreads, ns)
    xpKahan = kahanAdd(xpKahan, hackXp)
    const playerAfterHack = updatePlayerWithKahanXp(currentPlayer, xpKahan, ns)

    // Calculate weaken1 threads and XP with player state after hack (e.g., level 11)
    const { server: wkn1Server, player: wkn1Player } = wkn1ServerInstance(server, playerAfterHack, hackThreads, ns)
    const wkn1Threads = calculateWeakThreads(wkn1Server, wkn1Player, myCores, options)
    const wkn1Xp = calculateOperationXp(server, playerAfterHack, wkn1Threads, ns)
    xpKahan = kahanAdd(xpKahan, wkn1Xp)
    const playerAfterWkn1 = updatePlayerWithKahanXp(currentPlayer, xpKahan, ns)

    // Calculate grow threads and XP with player state after weaken1 (e.g., level 12)
    const { server: growServer, player: growPlayer } = growServerInstance(server, playerAfterWkn1, actualThreshold)
    const growThreads = calculateGrowThreads(growServer, growPlayer, moneyMax, myCores, ns, options)
    const growXp = calculateOperationXp(server, playerAfterWkn1, growThreads, ns)
    xpKahan = kahanAdd(xpKahan, growXp)
    const playerAfterGrow = updatePlayerWithKahanXp(currentPlayer, xpKahan, ns)

    // Calculate weaken2 threads and XP with player state after grow (e.g., level 13)
    const { server: wkn2Server, player: wkn2Player } = wkn2ServerInstance(
      server,
      playerAfterGrow,
      growThreads,
      ns,
      myCores
    )
    const wkn2Threads = calculateWeakThreads(wkn2Server, wkn2Player, myCores, options)
    const wkn2Xp = calculateOperationXp(server, playerAfterGrow, wkn2Threads, ns)
    xpKahan = kahanAdd(xpKahan, wkn2Xp)
    const playerAfterWkn2 = updatePlayerWithKahanXp(currentPlayer, xpKahan, ns)

    currentPlayer = playerAfterWkn2

    // Find nodes for each operation
    // ns.tprint(
    //   `Launching batch ${batchCounter + 1}/${batches}: H:${hackThreads} W1:${wkn1Threads} G:${growThreads} W2:${wkn2Threads} (Total RAM: ${totalBatchRam.toFixed(2)} GB)`
    // )
    // print nodes and their ram
    // ns.tprint(`Nodes: ${nodes.map((n) => `${n} (${ns.getServerMaxRam(n)} GB)`).join(", ")}`)

    const hackTotalRam = hackThreads * hackScriptRam
    const wkn1TotalRam = wkn1Threads * weakenScriptRam
    const growTotalRam = growThreads * growScriptRam
    const wkn2TotalRam = wkn2Threads * weakenScriptRam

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
        step: 0,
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
        step: 1,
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
        step: 2,
        coreSensitive: true,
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
        step: 3,
        coreSensitive: true,
      }
    )
  }

  // Now distribute all operations across nodes using knapsack approach
  // This will fit as many COMPLETE batches as possible
  const { assignments, completeBatches } = distributeBatchesAcrossNodes(ns, nodes, allOperations, {
    refCores: myCores,
    perHost: options.threadPlacement === "perHost",
    // Grow's security cost is per thread and not core-scaled, so a grow rescaled up for a weak host
    // needs a correspondingly larger wkn2. Same sizing the plan uses, with the grow's real count.
    wkn2ThreadsForGrow: (grownThreads) => {
      const { server: grownServer, player: grownPlayer } = wkn2ServerInstance(server, player, grownThreads, ns, myCores)
      return calculateWeakThreads(grownServer, grownPlayer, myCores, options)
    },
  })

  if (completeBatches < batches) {
    log(`INFO: Could only fit ${completeBatches} complete batches out of ${batches} requested (${assignments.length} operations)`)
  }

  if (usePorts) {
    clearHackIncomePort(ns)
  }
  const expectedHackReports = usePorts
    ? assignments.filter((a) => a.operation.scriptPath === scripts.hack).length
    : 0

  // Execute all assigned operations
  let lastPid = 0
  for (let i = 0; i < assignments.length; i++) {
    const { node, operation } = assignments[i]
    const pid = ns.exec(operation.scriptPath, node, operation.threads, ...operation.args)
    if (i === assignments.length - 1) {
      lastPid = pid
    }
  }

  const cycleStillRunning = () => lastPid > 0 && ns.isRunning(lastPid)

  let actualHackIncome = 0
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
      const batchIntervalMs = effectiveBatchDelay * 4
      actualHackIncome = await collectHackIncomeWhileBatchRuns(
        ns,
        expectedHackReports,
        batchIntervalMs,
        cycleStillRunning,
        BATCH_HACK_INCOME_PORT,
        shareLeftoverRam,
        whileAsleep
      )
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
  const predictedHackIncome = batchSteals.slice(0, completeBatches).reduce((sum, steal) => sum + steal, 0)

  return { completeBatches, actualHackIncome, predictedHackIncome }
}
