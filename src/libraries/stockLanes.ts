/**
 * Stock influence with the farm split into lanes: every company server the allocator picks
 * (libraries/stock/influenceLanes.ts) is batched at the same time, each with its own share of the
 * RAM, from one event loop. Cycles are launched detached (`executeBatches` with `detach`) and the
 * loop only checks whether their last process has finished, so no script waits on another.
 *
 * Per update the loop reads the trader's plan (port 31), credits finished cycles to the pin they
 * pushed, splits the RAM, and starts whatever lane is idle: a prep wave if its server is not at
 * minimum security and maximum money, a batch cycle otherwise. A cycle that would still be landing
 * at the next possible market flip is not started (the trader's directions can change there), and
 * close to a flip only fast servers get RAM.
 *
 * What a lane of a given size delivers comes from the same threshold search the batcher uses for
 * its targets, run once per server and RAM level and cached until the hacking level moves.
 */

import { NS, Player, Server } from "@ns"
import {
  calculateBatchThreads,
  calculateBatchTimings,
  executeBatches,
  getBatchHackingScripts,
  predictCycleTime,
} from "./batchExecution.js"
import { calculateGrowThreads, weakenPerThread } from "./batchCalculations.js"
import type { BatchOptions } from "./batchOptions.js"
import { getAvailableRam, getEffectiveMaxRam, getThreadMathCores } from "./ramUtils.js"
import { analyzeServerThresholds } from "./thresholdSearch.js"
import {
  DEFAULT_LANE_OPTIONS,
  LaneTracker,
  allocateLanes,
  laneLevels,
  type LaneAllocation,
  type LaneCandidate,
  type LaneOptions,
  type LaneRate,
} from "./stock/influenceLanes.js"
import { readStockInfluence, type InfluenceRequest, type InfluenceSide } from "./stock/influenceSchedule.js"
import { stockSymbolOfHost } from "./stock/stockServers.js"

/** Seconds between launching a cycle and its first operation starting, as the bench assumes. */
const LAUNCH_OVERHEAD_SECONDS = 1
/** Curves are recomputed once the hacking level has moved this much since they were built. */
const CURVE_LEVEL_DRIFT = 0.05
/** Money a server may lack and still count as prepped: the first hack just takes a little less. */
const PREPPED_MONEY_SHARE = 0.999

export interface StockLaneHooks {
  /** Worker hosts; called again now and then, since servers get bought. */
  nodes: () => string[]
  /** Called once per new host before anything runs on it. */
  setUpNode: (host: string) => Promise<void>
  /** Hacking level the analysis may assume (the `batch.js` level cap), if any. */
  hackLevelCap?: number
  options: BatchOptions
  /** Draw the state; `render` is awaited every loop. */
  show: (view: StockLaneView) => Promise<void>
  /** Sleep between updates (the tail log's layout-aware sleep). */
  sleep: (ms: number) => Promise<void>
  laneOptions?: Partial<LaneOptions>
  /** Seconds on the clock the trader's `#flipAt` uses; `Date.now() / 1000` in game. */
  now?: () => number
}

export interface StockLaneRow {
  host: string
  symbol: string
  side: InfluenceSide
  role: LaneAllocation["role"] | null
  allocatedGb: number
  state: "batching" | "prepping" | "waiting for flip" | "idle" | "too slow"
  runningGb: number
  /** Expected events per update at the allocated size. */
  eventsPerUpdate: number
  delivered: number
  pinned: boolean
  /** Seconds until the running cycle or prep wave lands. */
  landsIn: number
}

export interface StockLaneView {
  request: InfluenceRequest | null
  farmGb: number
  usedGb: number
  flipIn: number | undefined
  rows: StockLaneRow[]
  /** Building rate curves: done / total, while the first allocation waits on them. */
  analysing?: { done: number; total: number }
  cycles: number
  events: number
}

interface RunningLane {
  kind: "batch" | "prep"
  pid: number
  ramGb: number
  side: InfluenceSide
  /** Expected events the cycle delivers (0 for prep). */
  events: number
  endsAt: number
}

interface CurvePoint extends LaneRate {
  /** Events one cycle at this size delivers. */
  eventsPerCycle: number
}

/** Run the lanes forever (batch.ts stock mode). */
export async function runStockLanes(ns: NS, hooks: StockLaneHooks): Promise<never> {
  const laneOptions: LaneOptions = { ...DEFAULT_LANE_OPTIONS, ...hooks.laneOptions }
  const { options } = hooks
  const tracker = new LaneTracker(laneOptions)
  const running = new Map<string, RunningLane>()
  const curves = new Map<string, Map<number, CurvePoint | null>>()
  let curvesLevel = 0
  let nodes: string[] = []
  const known = new Set<string>()
  // RAM other scripts held when a node was first seen (the trader, this script): not the farm's.
  const reserved = new Map<string, number>()
  let nodesCheckedAt = -Infinity
  let cycles = 0
  let events = 0
  const scripts = getBatchHackingScripts(false)
  const clock = hooks.now ?? (() => Date.now() / 1000)

  for (;;) {
    const now = clock()
    if (now - nodesCheckedAt > 60) {
      nodes = hooks.nodes()
      for (const node of nodes) {
        if (known.has(node)) continue
        known.add(node)
        reserved.set(node, ns.getServerUsedRam(node))
        await hooks.setUpNode(node)
      }
      nodesCheckedAt = now
    }
    const player = ns.getPlayer()
    const level = Math.min(player.skills.hacking, hooks.hackLevelCap ?? Infinity)
    if (level > curvesLevel * (1 + CURVE_LEVEL_DRIFT)) {
      curves.clear()
      curvesLevel = level
    }
    const cores = getThreadMathCores(ns, nodes)
    const nodeRamLimit = Math.max(0, ...nodes.map((node) => getEffectiveMaxRam(ns, node, options.homeReserveGb)))

    // Cycles that finished count toward their pin, if the side they pushed is still wanted.
    const request = readStockInfluence(ns)
    if (request) tracker.observe(request)
    for (const [host, lane] of running) {
      if (lane.pid > 0 && ns.isRunning(lane.pid)) continue
      running.delete(host)
      if (lane.kind !== "batch") continue
      cycles++
      events += lane.events
      if (request && request.sides[host] === lane.side) tracker.record(host, lane.events)
    }

    let freeGb = 0
    for (const node of nodes) freeGb += getAvailableRam(ns, node, options.homeReserveGb)
    let usedGb = 0
    for (const lane of running.values()) usedGb += lane.ramGb
    let farmGb = 0
    for (const node of nodes) {
      farmGb += Math.max(0, getEffectiveMaxRam(ns, node, options.homeReserveGb) - (reserved.get(node) ?? 0))
    }
    const levels = laneLevels(farmGb, laneOptions.minLaneGb)
    const flipIn = request?.flipAt !== undefined ? request.flipAt - now : undefined

    // Rate curves: what a lane of each size delivers on each server the player can hack.
    const hosts = request
      ? Object.keys(request.sides).filter((host) => {
          const server = ns.getServer(host)
          return server.hasAdminRights && (server.moneyMax ?? 0) > 0 && (server.requiredHackingSkill ?? 0) <= level
        })
      : []
    const curvePlayer = levelledPlayer(ns, player, level)
    const pointAt = (host: string, ramGb: number): CurvePoint | null => {
      let curve = curves.get(host)
      if (!curve) curves.set(host, (curve = new Map()))
      let point = curve.get(ramGb)
      if (point === undefined) {
        point = analyseLane(ns, host, ramGb, Math.min(ramGb, nodeRamLimit), cores, curvePlayer, options, scripts)
        curve.set(ramGb, point)
      }
      return point
    }
    // The first pass builds every curve; yield between servers so the game keeps running.
    const missing = hosts.filter((host) => (curves.get(host)?.size ?? 0) < levels.length)
    if (missing.length > 0) {
      let done = hosts.length - missing.length
      for (const host of missing) {
        for (const ramGb of levels) {
          pointAt(host, ramGb)
          await hooks.sleep(0)
        }
        done++
        await hooks.show({
          request,
          farmGb,
          usedGb,
          flipIn,
          rows: [],
          analysing: { done, total: hosts.length },
          cycles,
          events,
        })
      }
    }

    // Split the RAM. Close to a flip only cycles that land before it are worth starting.
    let allocation: LaneAllocation[] = []
    const candidates: LaneCandidate[] = []
    if (request) {
      for (const host of hosts) {
        candidates.push({
          host,
          symbol: stockSymbolOfHost(host) ?? host,
          side: request.sides[host],
          volatility: request.volatility[host] ?? 0.01,
          capacity: request.capacity[host] ?? Infinity,
          rateAt: (ramGb) => pointAt(host, ramGb),
        })
      }
      const maxCycleSeconds = Math.min(
        laneOptions.maxCycleSeconds,
        flipIn !== undefined && flipIn >= 0 ? (flipIn - 3 - LAUNCH_OVERHEAD_SECONDS) / 1.05 : Infinity
      )
      allocation = allocateLanes(
        candidates,
        farmGb,
        tracker,
        maxCycleSeconds > 0 ? { ...laneOptions, maxCycleSeconds } : laneOptions,
        request.netWorth
      )
    }

    // Start every idle lane, in allocation order, with the RAM that is free now.
    const waiting = new Set<string>()
    for (const lane of allocation) {
      if (!request || running.has(lane.host)) continue
      const room = Math.min(lane.ramGb, freeGb)
      const size = levels.filter((ramGb) => ramGb <= room).pop()
      if (size === undefined) continue
      const server = ns.getServer(lane.host)
      const side = request.sides[lane.host]
      if (!isPrepped(server)) {
        const wave = launchPrepWave(ns, server, size, nodes, cores, options, scripts)
        if (wave) {
          running.set(lane.host, {
            kind: "prep",
            pid: wave.pid,
            ramGb: wave.ramGb,
            side,
            events: 0,
            endsAt: now + wave.seconds,
          })
          freeGb -= wave.ramGb
        }
        continue
      }
      const point = pointAt(lane.host, size)
      if (!point) continue
      if (
        request.flipAt !== undefined &&
        request.flipAt > now &&
        now + LAUNCH_OVERHEAD_SECONDS + point.cycleSeconds * 1.05 + 3 > request.flipAt
      ) {
        waiting.add(lane.host)
        continue
      }
      const cycle = await launchCycle(ns, server, curvePlayer, point, size, nodes, nodeRamLimit, cores, options)
      if (!cycle) continue
      running.set(lane.host, { kind: "batch", side, ...cycle, endsAt: now + cycle.seconds })
      freeGb -= cycle.ramGb
    }

    const allocated = new Map(allocation.map((lane) => [lane.host, lane]))
    usedGb = 0
    for (const lane of running.values()) usedGb += lane.ramGb
    const rows: StockLaneRow[] = candidates.map((candidate) => {
      const lane = allocated.get(candidate.host)
      const active = running.get(candidate.host)
      const rate = lane ? pointAt(candidate.host, lane.ramGb) : null
      return {
        host: candidate.host,
        symbol: candidate.symbol,
        side: candidate.side,
        role: lane?.role ?? null,
        allocatedGb: lane?.ramGb ?? 0,
        state: active
          ? active.kind === "batch"
            ? "batching"
            : "prepping"
          : waiting.has(candidate.host)
            ? "waiting for flip"
            : levels.some((ramGb) => pointAt(candidate.host, ramGb) !== null)
              ? "idle"
              : "too slow",
        runningGb: active?.ramGb ?? 0,
        eventsPerUpdate: (rate?.eventsPerSecond ?? 0) * 6,
        delivered: tracker.deliveredSinceSideChange(candidate.host),
        pinned: tracker.pinned(candidate.host),
        landsIn: active ? Math.max(0, active.endsAt - now) : 0,
      }
    })
    rows.sort((a, b) => b.allocatedGb - a.allocatedGb || b.runningGb - a.runningGb)
    await hooks.show({ request, farmGb, usedGb, flipIn, rows, cycles, events })
    await hooks.sleep(1000)
  }
}

function isPrepped(server: Server): boolean {
  return (
    (server.hackDifficulty ?? 0) <= (server.minDifficulty ?? 0) &&
    (server.moneyAvailable ?? 0) >= (server.moneyMax ?? 0) * PREPPED_MONEY_SHARE
  )
}

/** The player as the analysis should see them: at the level cap when there is one. */
function levelledPlayer(ns: NS, player: Player, level: number): Player {
  if (level >= player.skills.hacking) return player
  const copy: Player = { ...player, skills: { ...player.skills, hacking: level } }
  copy.exp = { ...player.exp, hacking: ns.formulas.skills.calculateExp(level, player.mults.hacking) }
  return copy
}

/** What one lane of `ramGb` on `host` delivers, from the batcher's threshold search. */
function analyseLane(
  ns: NS,
  host: string,
  ramGb: number,
  nodeRamLimit: number,
  cores: number,
  player: Player,
  options: BatchOptions,
  scripts: ReturnType<typeof getBatchHackingScripts>
): CurvePoint | null {
  const server = ns.getServer(host)
  server.hackDifficulty = server.minDifficulty
  server.moneyAvailable = server.moneyMax
  const moneyMax = server.moneyMax ?? 0
  if (!(moneyMax > 0) || !(ramGb > 0)) return null
  const analysis = analyzeServerThresholds(ns, server, {
    totalMaxRam: ramGb,
    nodeRamLimit,
    myCores: cores,
    batchDelay: options.batchDelay,
    nodes: [],
    prepTime: 0,
    batchCycles: 10,
    player,
    hackScriptRam: ns.getScriptRam(scripts.hack),
    weakenScriptRam: ns.getScriptRam(scripts.weaken),
    growScriptRam: ns.getScriptRam(scripts.grow),
    options,
  })
  const row = analysis.rows.find((candidate) => candidate.threshold === analysis.optimalThreshold)
  if (!row || !(row.batches > 0) || !(row.moneyPerCycle > 0) || !(row.cycleTime > 0)) return null
  const eventsPerCycle = (row.moneyPerCycle * ns.formulas.hacking.hackChance(server, player)) / moneyMax
  const cycleSeconds = row.cycleTime / 1000
  return {
    eventsPerCycle,
    eventsPerSecond: eventsPerCycle / cycleSeconds,
    cycleSeconds,
    hackThreshold: analysis.optimalThreshold,
  }
}

/** Launch one detached batch cycle of `ramGb` on a prepped server. */
async function launchCycle(
  ns: NS,
  live: Server,
  player: Player,
  point: CurvePoint,
  ramGb: number,
  nodes: string[],
  nodeRamLimit: number,
  cores: number,
  options: BatchOptions
): Promise<{ pid: number; ramGb: number; events: number; seconds: number } | null> {
  const server: Server = { ...live, hackDifficulty: live.minDifficulty, moneyAvailable: live.moneyMax }
  const config = {
    target: server.hostname,
    server,
    player,
    hackThreshold: point.hackThreshold,
    batchDelay: options.batchDelay,
    myCores: cores,
    nodes,
    totalMaxRam: ramGb,
    ramThreshold: options.ramThreshold,
    nodeRamLimit: Math.min(nodeRamLimit, ramGb),
    options,
    usePorts: false,
    detach: true,
  }
  const threads = calculateBatchThreads(ns, config)
  const timings = calculateBatchTimings(ns, server, player, options.batchDelay, options.batchStrategy)
  const result = await executeBatches(ns, config, threads, timings)
  if (!(result.completeBatches > 0) || !result.lastPid) return null
  const moneyMax = server.moneyMax ?? 1
  const events = (result.predictedHackIncome * ns.formulas.hacking.hackChance(server, player)) / moneyMax
  return {
    pid: result.lastPid,
    ramGb: result.completeBatches * threads.totalBatchRam,
    events,
    seconds: predictCycleTime(timings, result.completeBatches) / 1000 + LAUNCH_OVERHEAD_SECONDS,
  }
}

/**
 * One prep wave on `server` within `ramGb`: weaken to the floor, grow to the cap, weaken the grow's
 * security, landing in that order. Whatever does not fit is left for the next wave. Returns the
 * process that lands last.
 */
function launchPrepWave(
  ns: NS,
  server: Server,
  ramGb: number,
  nodes: string[],
  cores: number,
  options: BatchOptions,
  scripts: ReturnType<typeof getBatchHackingScripts>
): { pid: number; ramGb: number; seconds: number } | null {
  const host = server.hostname
  const player = ns.getPlayer()
  const weakenRam = ns.getScriptRam(scripts.weaken)
  const growRam = ns.getScriptRam(scripts.grow)
  const perThread = weakenPerThread(cores)
  const excess = Math.max(0, (server.hackDifficulty ?? 0) - (server.minDifficulty ?? 0))
  let firstWeaken = excess > 0 ? Math.ceil((excess * options.weakenSecurityTopUp) / perThread) : 0
  firstWeaken = Math.min(firstWeaken, Math.floor(ramGb / weakenRam))
  let budget = ramGb - firstWeaken * weakenRam
  let grow = 0
  let secondWeaken = 0
  const moneyMax = server.moneyMax ?? 0
  if ((server.moneyAvailable ?? 0) < moneyMax && budget > growRam + weakenRam) {
    const floor: Server = { ...server, hackDifficulty: server.minDifficulty }
    const wanted = calculateGrowThreads(floor, player, moneyMax, cores, ns, options)
    const weakenFor = (threads: number) =>
      Math.ceil((ns.growthAnalyzeSecurity(threads, undefined, cores) * options.weakenSecurityTopUp) / perThread)
    grow = wanted
    // Shrink the grow until it and its weaken fit what is left.
    while (grow > 0 && grow * growRam + weakenFor(grow) * weakenRam > budget) {
      grow = Math.floor(grow * Math.min(0.9, budget / (grow * growRam + weakenFor(grow) * weakenRam)))
    }
    secondWeaken = grow > 0 ? weakenFor(grow) : 0
    budget -= grow * growRam + secondWeaken * weakenRam
  }
  if (firstWeaken + grow + secondWeaken === 0) return null

  const weakenMs = ns.formulas.hacking.weakenTime(server, player)
  const growMs = ns.formulas.hacking.growTime(server, player)
  const delay = options.batchDelay
  const waves: { script: string; ram: number; threads: number; additionalMsec: number }[] = [
    { script: scripts.weaken, ram: weakenRam, threads: firstWeaken, additionalMsec: 0 },
    { script: scripts.grow, ram: growRam, threads: grow, additionalMsec: Math.max(0, weakenMs + delay - growMs) },
    { script: scripts.weaken, ram: weakenRam, threads: secondWeaken, additionalMsec: 2 * delay },
  ]
  const free = new Map(nodes.map((node) => [node, getAvailableRam(ns, node, options.homeReserveGb)]))
  let lastPid = 0
  let used = 0
  let landsMs = 0
  for (const wave of waves) {
    let left = wave.threads
    for (const node of nodes) {
      if (left <= 0) break
      const fits = Math.min(left, Math.floor((free.get(node) ?? 0) / wave.ram))
      if (fits <= 0) continue
      const pid = ns.exec(wave.script, node, fits, host, wave.additionalMsec)
      if (pid === 0) continue
      lastPid = pid
      left -= fits
      used += fits * wave.ram
      free.set(node, (free.get(node) ?? 0) - fits * wave.ram)
      landsMs = Math.max(landsMs, (wave.script === scripts.grow ? growMs : weakenMs) + wave.additionalMsec)
    }
  }
  if (lastPid === 0) return null
  return { pid: lastPid, ramGb: used, seconds: landsMs / 1000 + LAUNCH_OVERHEAD_SECONDS }
}
