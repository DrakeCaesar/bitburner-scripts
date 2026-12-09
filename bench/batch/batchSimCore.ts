/**
 * Batch (HWGW) simulator: a port of the game's hacking model plus a virtual-time server farm, driven
 * by the shipped batch code (`src/libraries/batchCalculations.ts`, `batchExecution.ts`) through a
 * fake NS. It answers the question the batch UI prints as "Predicted vs Actual": do the predicted
 * cycle time, income and target state survive contact with the real formulas?
 *
 * Ported from `../bitburner-src/src` (BitNode 1 multipliers, all 1):
 * - `Hacking.ts` — hack chance / exp / percent / time formulas
 * - `Server/formulas/grow.ts` — server growth log/amount and grow money
 * - `Server/ServerHelpers.ts` — numCycleForGrowthCorrected, getCoreBonus, getWeakenEffect
 * - `Server/Server.ts` — constructor (moneyMax = 25 × metadata money, minDifficulty = round(sec/3)),
 *   fortify/weaken/capDifficulty
 * - `PersonObjects/formulas/skill.ts` — calculateSkill/calculateExp
 * - `NetscriptFunctions.ts` — hack/grow/weaken: delay first (state at call time), then the effect
 *   (state at completion time)
 * - `NetscriptPort.ts` — a write drops the oldest entry once the port holds MaxPortCapacity (50)
 *
 * Bundle + run: pnpm run test:batch
 */

import type { NS, Player, Server } from "@ns"
import { prepareServerMultiNode } from "../../src/libraries/batchCalculations.js"
import { DEFAULT_BATCH_OPTIONS, type BatchOptions } from "../../src/libraries/batchOptions.js"
import {
  calculateBatchThreads,
  calculateBatchTimings,
  getPortDrainIntervalMs,
  planBatches,
  predictCycleTime,
  executeBatches,
} from "../../src/libraries/batchExecution.js"
import { analyzeServerThresholds } from "../../src/libraries/thresholdSearch.js"
import { getThreadMathCores } from "../../src/libraries/ramUtils.js"
import { HACK_INCOME_PORT_CAPACITY } from "../../src/libraries/ports.js"

// #region Game: formulas

const HACK_FACTOR = 1.75
const HACK_BALANCE_FACTOR = 240
const HACK_TIME_MULTIPLIER = 5
const HACK_TIME_BASE_DIFF = 500
const HACK_TIME_BASE_SKILL = 50
const HACK_TIME_DIFF_FACTOR = 2.5
const GROW_TIME_MULTIPLIER = 3.2
const WEAKEN_TIME_MULTIPLIER = 4
const SERVER_BASE_GROWTH_INCR = 0.03
const SERVER_MAX_GROWTH_LOG = 0.00349388925425578
const SERVER_FORTIFY_AMOUNT = 0.002
const SERVER_WEAKEN_AMOUNT = 0.05
/** Metadata `moneyAvailable` is a base value; the game's moneyMax is 25x it. */
const MONEY_MAX_MULT = 25

export const EMPTY_PORT_DATA = "NULL PORT DATA"

export function clampNumber(value: number, min: number, max: number): number {
  if (Number.isNaN(value)) return min
  return Math.max(Math.min(value, max), min)
}

export interface SimMults {
  hacking: number
  hacking_chance: number
  hacking_exp: number
  hacking_money: number
  hacking_speed: number
  hacking_grow: number
}

/** The `Person`/`Player` surface the batch code and these formulas touch. */
export interface SimPlayer {
  skills: { hacking: number; intelligence: number }
  exp: { hacking: number; intelligence: number }
  mults: SimMults
}

export interface SimServer {
  hostname: string
  moneyAvailable: number
  moneyMax: number
  /** Current security level. */
  hackDifficulty: number
  /** Security level the server was created at (the exp formula uses it). */
  baseDifficulty: number
  minDifficulty: number
  requiredHackingSkill: number
  serverGrowth: number
  cpuCores: number
  maxRam: number
  ramUsed: number
  hasAdminRights: boolean
}

export interface ForeignServerSpec {
  hostname: string
  /** Metadata `hackDifficulty` — the server's starting security. */
  hackDifficulty: number
  /** Metadata `moneyAvailable` — the base value, not moneyMax. */
  baseMoney: number
  requiredHackingSkill: number
  serverGrowth: number
}

/** `new Server(params)` for a foreign server, plus root access. */
export function createForeignServer(spec: ForeignServerSpec): SimServer {
  const difficulty = Math.min(spec.hackDifficulty, 100)
  return {
    hostname: spec.hostname,
    moneyAvailable: spec.baseMoney,
    moneyMax: MONEY_MAX_MULT * spec.baseMoney,
    hackDifficulty: difficulty,
    baseDifficulty: difficulty,
    minDifficulty: Math.min(Math.max(1, Math.round(difficulty / 3)), 100),
    requiredHackingSkill: spec.requiredHackingSkill,
    serverGrowth: spec.serverGrowth,
    cpuCores: 1,
    maxRam: 0,
    ramUsed: 0,
    hasAdminRights: true,
  }
}

/** PersonObjects/formulas/skill.ts */
export function calculateSkill(exp: number, mult = 1): number {
  if (mult === 0) return 1
  return clampNumber(Math.floor(mult * (32 * Math.log(exp + 534.6) - 200)), 1, Number.MAX_VALUE)
}

export function calculateExp(skill: number, mult = 1): number {
  return clampNumber(Math.exp((skill / mult + 200) / 32) - 534.6, 0, Number.MAX_VALUE)
}

/** `Player` with only hacking levelled; exp derives from the level like the game. */
export function createPlayer(hackingLevel: number): SimPlayer {
  return {
    skills: { hacking: hackingLevel, intelligence: 0 },
    exp: { hacking: calculateExp(hackingLevel), intelligence: 0 },
    mults: {
      hacking: 1,
      hacking_chance: 1,
      hacking_exp: 1,
      hacking_money: 1,
      hacking_speed: 1,
      hacking_grow: 1,
    },
  }
}

/** Hacking.ts — never exactly 1: the difficulty factor caps it at (100 - security) / 100. */
export function calculateHackingChance(server: SimServer, player: SimPlayer): number {
  const hackDifficulty = server.hackDifficulty
  if (!server.hasAdminRights || hackDifficulty >= 100) return 0
  const difficultyMult = (100 - hackDifficulty) / 100
  const skillMult = clampNumber(HACK_FACTOR * player.skills.hacking, 1, Number.MAX_VALUE)
  const skillChance = (skillMult - server.requiredHackingSkill) / skillMult
  const chance = skillChance * difficultyMult * player.mults.hacking_chance
  return clampNumber(chance, 0, 1)
}

export function calculateHackingExpGain(server: SimServer, player: SimPlayer): number {
  return (3 + server.baseDifficulty * 0.3) * player.mults.hacking_exp
}

export function calculatePercentMoneyHacked(server: SimServer, player: SimPlayer): number {
  const hackDifficulty = server.hackDifficulty
  if (hackDifficulty >= 100) return 0
  const difficultyMult = (100 - hackDifficulty) / 100
  const skillMult = (player.skills.hacking - (server.requiredHackingSkill - 1)) / player.skills.hacking
  const percent = (difficultyMult * skillMult * player.mults.hacking_money) / HACK_BALANCE_FACTOR
  return Math.min(1, Math.max(percent, 0))
}

/** Returns seconds, like the game. */
export function calculateHackingTime(server: SimServer, player: SimPlayer): number {
  const difficultyMult = server.requiredHackingSkill * server.hackDifficulty
  const skillFactor =
    (HACK_TIME_DIFF_FACTOR * difficultyMult + HACK_TIME_BASE_DIFF) / (player.skills.hacking + HACK_TIME_BASE_SKILL)
  return (HACK_TIME_MULTIPLIER * skillFactor) / player.mults.hacking_speed
}

export const calculateGrowTime = (server: SimServer, player: SimPlayer): number =>
  GROW_TIME_MULTIPLIER * calculateHackingTime(server, player)
export const calculateWeakenTime = (server: SimServer, player: SimPlayer): number =>
  WEAKEN_TIME_MULTIPLIER * calculateHackingTime(server, player)

export const getCoreBonus = (cores = 1): number => 1 + (cores - 1) / 16

export function calculateServerGrowthLog(server: SimServer, threads: number, player: SimPlayer, cores = 1): number {
  if (!server.serverGrowth) return -Infinity
  const numServerGrowthCycles = Math.max(threads, 0)
  let adjGrowthLog = Math.log1p(SERVER_BASE_GROWTH_INCR / server.hackDifficulty)
  if (adjGrowthLog >= SERVER_MAX_GROWTH_LOG) adjGrowthLog = SERVER_MAX_GROWTH_LOG
  const serverGrowthPercentage = server.serverGrowth / 100
  return adjGrowthLog * serverGrowthPercentage * player.mults.hacking_grow * getCoreBonus(cores) * numServerGrowthCycles
}

export const calculateServerGrowth = (server: SimServer, threads: number, player: SimPlayer, cores = 1): number =>
  server.serverGrowth ? Math.exp(calculateServerGrowthLog(server, threads, player, cores)) : 0

/** grow.ts calculateGrowMoney: includes the additive +1/thread and the moneyMax cap. */
export function calculateGrowMoney(server: SimServer, threads: number, player: SimPlayer, cores = 1): number {
  const serverGrowth = Math.max(calculateServerGrowth(server, threads, player, cores), 1)
  let money = server.moneyAvailable + threads
  money *= serverGrowth
  if (money > server.moneyMax || Number.isNaN(money)) money = server.moneyMax
  return money
}

/** ServerHelpers.ts numCycleForGrowthCorrected — Newton-Raphson in log space. */
export function numCycleForGrowthCorrected(
  server: SimServer,
  targetMoney: number,
  startMoney: number,
  cores = 1,
  player: SimPlayer
): number {
  if (!server.serverGrowth) return Infinity
  if (startMoney < 0) startMoney = 0
  if (targetMoney > server.moneyMax) targetMoney = server.moneyMax
  if (targetMoney <= startMoney) return 0

  const k = calculateServerGrowthLog(server, 1, player, cores)
  const guess = (targetMoney - startMoney) / (1 + (targetMoney * (1 / 16) + startMoney * (15 / 16)) * k)
  let x = guess
  let diff: number
  do {
    const ox = startMoney + x
    const newx = (x - ox * Math.log(ox / targetMoney)) / (1 + ox * k)
    diff = newx - x
    x = newx
  } while (diff < -1 || diff > 1)

  const ccycle = Math.ceil(x)
  if (ccycle - x > 0.999999) {
    const fcycle = ccycle - 1
    if (targetMoney <= (startMoney + fcycle) * Math.exp(k * fcycle)) return fcycle
  }
  if (ccycle >= x + (Math.abs(diff) + 0.000001)) return ccycle
  if (targetMoney <= (startMoney + ccycle) * Math.exp(k * ccycle)) return ccycle
  return ccycle + 1
}

export const getWeakenEffect = (threads: number, cores: number): number =>
  SERVER_WEAKEN_AMOUNT * threads * getCoreBonus(cores)

/** Server.capDifficulty: min security is the floor (1 and 100 are the absolute bounds). */
function capDifficulty(server: SimServer): void {
  if (server.hackDifficulty < server.minDifficulty) server.hackDifficulty = server.minDifficulty
  if (server.hackDifficulty < 1) server.hackDifficulty = 1
  if (server.hackDifficulty > 100) server.hackDifficulty = 100
}

export function fortify(server: SimServer, amount: number): void {
  server.hackDifficulty += amount
  capDifficulty(server)
}

export function weaken(server: SimServer, amount: number): void {
  server.hackDifficulty -= amount
  capDifficulty(server)
}

/**
 * ServerHelpers.ts processSingleServerGrowth. The security increase follows the growth cycles that
 * actually landed (capped by the threads spent), not the threads launched.
 */
export function processSingleServerGrowth(
  server: SimServer,
  threads: number,
  cores: number,
  player: SimPlayer
): number {
  const before = server.moneyAvailable
  server.moneyAvailable = calculateGrowMoney(server, threads, player, cores)
  if (before !== server.moneyAvailable) {
    const usedCycles = Math.min(
      Math.max(0, Math.ceil(numCycleForGrowthCorrected(server, server.moneyAvailable, before, cores, player))),
      threads
    )
    fortify(server, 2 * SERVER_FORTIFY_AMOUNT * usedCycles)
  }
  if (server.moneyAvailable === 0 && before === 0) return 1
  if (before === 0) return server.moneyAvailable
  return server.moneyAvailable / before
}

// #endregion

// #region Sim: servers, scripts, virtual clock

export function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export interface SimNodeSpec {
  hostname: string
  ram: number
  cores: number
}

/** Static per-thread RAM of the batch workers: the game's 1.6 GB base cost plus the operation. */
export const DEFAULT_SCRIPT_RAM = { hack: 1.7, grow: 1.75, weaken: 1.75 }

export type OperationKind = "hack" | "grow" | "weaken"

export interface SimOp {
  pid: number
  kind: OperationKind
  /** Host running the worker script. */
  host: string
  target: string
  threads: number
  ram: number
  startAt: number
  finishAt: number
  /** Port the hack worker reports income to (0 = none). */
  reportPort: number
}

export interface SimSample {
  /** Milliseconds since the measured window started. */
  t: number
  money: number
  security: number
  /** The operation that produced this state ("start" for the window's first sample). */
  kind: OperationKind | "start"
}

export interface SimStats {
  execs: number
  /** execs the game would refuse (no RAM or unknown host) — a batch script bug when > 0. */
  execFailures: number
  hacks: number
  hackSuccesses: number
  /** Income the hacks actually stole on the target. */
  stolen: number
  /** What the landed hacks would have taken had the target been at max money: threads × percent × moneyMax. */
  potential: number
  /** Income the batch script read back out of the port (set by runScenario). */
  collected: number
  /** Hack reports lost because the port was full (capacity 50) when a hack finished. */
  portDrops: number
  /** Money that was in those lost reports. */
  droppedValue: number
  /**
   * Sum over landed hacks of (money taken / max money), and over landed grows of (money added / max
   * money). Each is the expected number of stock-forecast nudges had that kind of op been flagged
   * `{ stock: true }` (bitburner-src PlayerInfluencing.ts): one trial per call at that probability.
   */
  hackShare: number
  growShare: number
}

/**
 * A server farm with a virtual clock. `exec` schedules the game's delay-then-effect behaviour; the
 * clock only moves when the batch code sleeps, and every operation that finishes on the way is
 * applied in finish order.
 */
export class BatchSim {
  now = 0
  readonly servers = new Map<string, SimServer>()
  readonly player: SimPlayer
  readonly scriptRam: Record<OperationKind, number> = { ...DEFAULT_SCRIPT_RAM }
  readonly stats: SimStats = {
    execs: 0,
    execFailures: 0,
    hacks: 0,
    hackSuccesses: 0,
    stolen: 0,
    potential: 0,
    collected: 0,
    portDrops: 0,
    droppedValue: 0,
    hackShare: 0,
    growShare: 0,
  }
  /** Abort the run if the batch loop sleeps past this (a non-converging prep, for example). */
  maxTimeMs = 2 * 60 * 60 * 1000
  /** Optional per-operation observer: receives the op and the target's state after the effect. */
  trace?: (op: SimOp, state: { money: number; security: number; stolen: number }) => void
  /** Target state after every landed operation (absolute sim time), for the charts. */
  readonly samples: { t: number; money: number; security: number; kind: OperationKind | "start" }[] = []
  private trackedTarget: string | null = null

  private readonly seed: number
  private readonly running = new Map<number, SimOp>()
  private readonly heap: SimOp[] = []
  private readonly ports = new Map<number, string[]>()
  private readonly history: SimOp[] = []
  private nextPid = 1

  constructor(playerLevel: number, seed: number) {
    this.player = createPlayer(playerLevel)
    this.seed = seed >>> 0
  }

  /** Sample the tracked target's state (called after every landed op and at window edges). */
  sampleTarget(hostname: string, kind: OperationKind | "start"): void {
    const server = this.getServer(hostname)
    this.samples.push({ t: this.now, money: server.moneyAvailable, security: server.hackDifficulty, kind })
  }

  /** Start recording the target's state; one sample per operation that lands on it. */
  trackTarget(hostname: string): void {
    this.trackedTarget = hostname
    this.samples.length = 0
    this.sampleTarget(hostname, "start")
  }

  addNode(spec: SimNodeSpec): void {
    this.servers.set(spec.hostname, {
      hostname: spec.hostname,
      moneyAvailable: 0,
      moneyMax: 0,
      hackDifficulty: 1,
      baseDifficulty: 1,
      minDifficulty: 1,
      requiredHackingSkill: 1,
      serverGrowth: 1,
      cpuCores: spec.cores,
      maxRam: spec.ram,
      ramUsed: 0,
      hasAdminRights: true,
    })
  }

  addServer(server: SimServer): void {
    this.servers.set(server.hostname, server)
  }

  getServer(hostname: string): SimServer {
    const server = this.servers.get(hostname)
    if (!server) throw new Error(`sim: no server '${hostname}'`)
    return server
  }

  /** Duration in ms of one operation, computed the way the game's ns.hack/grow/weaken do at call time. */
  operationDurationMs(kind: OperationKind, target: SimServer): number {
    switch (kind) {
      case "hack":
        return calculateHackingTime(target, this.player) * 1000
      case "grow":
        return calculateGrowTime(target, this.player) * 1000
      case "weaken":
        return calculateWeakenTime(target, this.player) * 1000
    }
  }

  /**
   * `ns.exec(script, host, threads, target, additionalMsec, ...)`. Returns 0 when the game would
   * refuse (unknown script/host, no root, not enough RAM, a thread count that is not a positive
   * integer — the game throws "threads must be a positive integer, was 0" instead of running).
   */
  exec(script: string, host: string, threads: number, args: (string | number | boolean)[]): number {
    this.stats.execs++
    const kind = operationKindOf(script)
    const hostServer = this.servers.get(host)
    const targetName = String(args[0] ?? "")
    const target = this.servers.get(targetName)
    if (!kind || !hostServer || !hostServer.hasAdminRights || !target) {
      this.stats.execFailures++
      return 0
    }
    // The game rejects anything but a positive integer here, so a batch sized at zero threads is an
    // error in the thread math, not something a farm can absorb. Counting it as a failed exec makes
    // "every exec started" catch it.
    if (!Number.isInteger(threads) || threads < 1) {
      this.stats.execFailures++
      return 0
    }
    const ram = this.scriptRam[kind] * threads
    // The game keeps `ramUsed` at two decimals (`BaseServer.updateRamUsed` → `roundToTwo`), and its
    // exec check is a strict `ramUsed + ram > maxRam`. Accumulating raw floats instead drifts a few
    // ULPs below zero-free and refuses an exec the game accepts.
    if (Math.round((hostServer.ramUsed + ram) * 100) / 100 > hostServer.maxRam) {
      this.stats.execFailures++
      return 0
    }

    const additionalMsec = args.length > 1 ? Number(args[1]) || 0 : 0
    const reportPort = args.length >= 6 ? Number(args[5]) : 0
    const pid = this.nextPid++
    const op: SimOp = {
      pid,
      kind,
      host,
      target: targetName,
      threads,
      ram,
      startAt: this.now,
      finishAt: this.now + this.operationDurationMs(kind, target) + additionalMsec,
      reportPort,
    }
    hostServer.ramUsed = Math.min(hostServer.maxRam, Math.round((hostServer.ramUsed + ram) * 100) / 100)
    this.running.set(pid, op)
    this.pushHeap(op)
    return pid
  }

  isRunning(pid: number): boolean {
    return this.running.has(pid)
  }

  /** Move the clock forward, applying every operation that finishes along the way. */
  advance(ms: number): void {
    if (!(ms >= 0)) throw new Error(`sim: advance(${ms})`)
    const until = this.now + ms
    if (until > this.maxTimeMs) {
      throw new Error(`sim: clock reached ${(until / 1000).toFixed(0)}s — the batch loop is not converging`)
    }
    for (;;) {
      const op = this.heap[0]
      if (!op || op.finishAt > until) break
      this.popHeap()
      this.now = op.finishAt
      this.finishOp(op)
    }
    this.now = until
  }

  /** Operations in completion order, for timeline dumps. */
  get completedOps(): readonly SimOp[] {
    return this.history
  }

  writePort(port: number, value: string): void {
    if (!port) return
    let queue = this.ports.get(port)
    if (!queue) {
      queue = []
      this.ports.set(port, queue)
    }
    queue.push(value)
    while (queue.length > HACK_INCOME_PORT_CAPACITY) {
      const dropped = queue.shift()!
      this.stats.portDrops++
      this.stats.droppedValue += Number(dropped) || 0
    }
  }

  peek(port: number): string {
    const queue = this.ports.get(port)
    return queue && queue.length ? queue[0]! : EMPTY_PORT_DATA
  }

  read(port: number): string {
    const queue = this.ports.get(port)
    if (!queue || !queue.length) return EMPTY_PORT_DATA
    return queue.shift()!
  }

  clearPort(port: number): void {
    this.ports.delete(port)
  }

  private finishOp(op: SimOp): void {
    this.running.delete(op.pid)
    this.history.push(op)
    const host = this.getServer(op.host)
    host.ramUsed = Math.max(0, Math.round((host.ramUsed - op.ram) * 100) / 100)
    const target = this.getServer(op.target)
    let stolen = 0

    switch (op.kind) {
      case "hack": {
        this.stats.hacks++
        // Roll per pid, not from one shared stream, so two runs of the same scenario make the same
        // call on the same operation however the variants differ around it.
        const roll = mulberry32((this.seed ^ Math.imul(op.pid, 0x9e3779b1)) >>> 0)()
        const success = roll < calculateHackingChance(target, this.player)
        if (success) {
          this.stats.hackSuccesses++
          const percentHacked = calculatePercentMoneyHacked(target, this.player)
          const maxThreadNeeded = Math.ceil(1 / percentHacked)
          const cap = Number.isFinite(maxThreadNeeded) ? maxThreadNeeded : 1e6
          stolen = Math.max(0, Math.min(target.moneyAvailable * percentHacked * op.threads, target.moneyAvailable))
          target.moneyAvailable = Math.max(0, target.moneyAvailable - stolen)
          fortify(target, SERVER_FORTIFY_AMOUNT * Math.min(op.threads, cap))
          this.stats.stolen += stolen
          if (target.moneyMax > 0) this.stats.hackShare += Math.min(1, stolen / target.moneyMax)
          this.stats.potential += target.moneyMax * percentHacked * op.threads
        }
        this.gainHackingExp((calculateHackingExpGain(target, this.player) * op.threads) / (success ? 1 : 4))
        // hack.js writes ns.hack()'s return value (the money gained) to the report port.
        if (op.reportPort > 0) this.writePort(op.reportPort, String(stolen))
        break
      }
      case "grow": {
        const before = target.moneyAvailable
        processSingleServerGrowth(target, op.threads, host.cpuCores, this.player)
        if (target.moneyMax > 0) {
          this.stats.growShare += Math.min(1, Math.max(0, target.moneyAvailable - before) / target.moneyMax)
        }
        this.gainHackingExp(calculateHackingExpGain(target, this.player) * op.threads)
        break
      }
      case "weaken": {
        weaken(target, getWeakenEffect(op.threads, host.cpuCores))
        this.gainHackingExp(calculateHackingExpGain(target, this.player) * op.threads)
        break
      }
    }

    this.trace?.(op, { money: target.moneyAvailable, security: target.hackDifficulty, stolen })
    if (this.trackedTarget === op.target) this.sampleTarget(op.target, op.kind)
  }

  /** Person.gainHackingExp: skills.hacking follows exp through calculateSkill. */
  private gainHackingExp(exp: number): void {
    this.player.exp.hacking += exp
    this.player.skills.hacking = calculateSkill(this.player.exp.hacking, this.player.mults.hacking)
  }

  private pushHeap(op: SimOp): void {
    const heap = this.heap
    heap.push(op)
    let index = heap.length - 1
    while (index > 0) {
      const parent = (index - 1) >> 1
      if (!heapLess(heap[index]!, heap[parent]!)) break
      const swap = heap[index]!
      heap[index] = heap[parent]!
      heap[parent] = swap
      index = parent
    }
  }

  private popHeap(): void {
    const heap = this.heap
    const last = heap.pop()!
    if (!heap.length) return
    heap[0] = last
    let index = 0
    for (;;) {
      const left = index * 2 + 1
      const right = left + 1
      let best = index
      if (left < heap.length && heapLess(heap[left]!, heap[best]!)) best = left
      if (right < heap.length && heapLess(heap[right]!, heap[best]!)) best = right
      if (best === index) break
      const swap = heap[index]!
      heap[index] = heap[best]!
      heap[best] = swap
      index = best
    }
  }
}

/** Ties go to the earlier exec, which is the order the game's timers fire in. */
function heapLess(a: SimOp, b: SimOp): boolean {
  return a.finishAt === b.finishAt ? a.pid < b.pid : a.finishAt < b.finishAt
}

export function operationKindOf(script: string): OperationKind | null {
  if (script.endsWith("hack.js") || script.endsWith("hackDebug.js")) return "hack"
  if (script.endsWith("grow.js") || script.endsWith("growDebug.js")) return "grow"
  if (script.endsWith("weaken.js") || script.endsWith("weakenDebug.js")) return "weaken"
  return null
}

// #endregion

// #region Sim: fake NS

export interface SimPortHandle {
  peek(): string
  read(): string
  write(value: string): void
  tryWrite(value: string): boolean
  full(): boolean
  empty(): boolean
  clear(): void
}

function formatNumber(n: number, fractionalDigits = 3): string {
  if (!Number.isFinite(n)) return String(n)
  const units = ["", "k", "m", "b", "t", "q", "Q", "S", "s"]
  let value = n
  let unit = 0
  while (Math.abs(value) >= 1000 && unit < units.length - 1) {
    value /= 1000
    unit++
  }
  return `${Number(value.toFixed(fractionalDigits))}${units[unit]}`
}

/** The NS subset the batch pipeline touches. Cast to NS when calling in-game code. */
export interface BatchNsStub {
  args: (string | number | boolean)[]
  pid: number
  getServer(host: string): Server
  getPlayer(): Player
  getServerMaxRam(host: string): number
  getServerUsedRam(host: string): number
  getServerMoneyAvailable(host: string): number
  getServerSecurityLevel(host: string): number
  getServerMinSecurityLevel(host: string): number
  getServerMaxMoney(host: string): number
  getScriptRam(script: string): number
  exec(script: string, host: string, threads?: number, ...args: (string | number | boolean)[]): number
  isRunning(pid: number): boolean
  sleep(ms: number): Promise<boolean>
  tprint(...args: unknown[]): void
  print(...args: unknown[]): void
  hackAnalyzeSecurity(threads: number, host?: string): number
  growthAnalyzeSecurity(threads: number, host?: string, cores?: number): number
  clearPort(port: number): void
  getPortHandle(port: number): SimPortHandle
  writePort(port: number, value: string): void
  peek(port: number): string
  readPort(port: number): string
  port: {
    getHandle(port: number): SimPortHandle
    peek(port: number): string
    read(port: number): string
    write(port: number, value: string): void
    tryWrite(port: number, value: string): boolean
    clear(port: number): void
    isFull(port: number): boolean
    isEmpty(port: number): boolean
  }
  formulas: {
    hacking: {
      hackChance(server: Server, player: Player): number
      hackPercent(server: Server, player: Player): number
      hackExp(server: Server, player: Player): number
      hackTime(server: Server, player: Player): number
      growTime(server: Server, player: Player): number
      weakenTime(server: Server, player: Player): number
      growThreads(server: Server, player: Player, targetMoney: number, cores?: number): number
      growPercent(server: Server, threads: number, player: Player, cores?: number): number
    }
    skills: { calculateSkill(exp: number, mult?: number): number }
  }
  format: {
    number(n: number, fractionalDigits?: number): string
    ram(gb: number): string
    time(ms: number): string
    percent(n: number, fractionalDigits?: number): string
  }
}

const asSimServer = (server: Server): SimServer => server as unknown as SimServer
const asSimPlayer = (player: Player): SimPlayer => player as unknown as SimPlayer

/** Public copy of a server, the way `ns.getServer` returns it. */
export function serverCopy(server: SimServer): Server {
  return {
    hostname: server.hostname,
    ip: "1.1.1.1",
    sshPortOpen: true,
    ftpPortOpen: true,
    smtpPortOpen: true,
    httpPortOpen: true,
    sqlPortOpen: true,
    hasAdminRights: server.hasAdminRights,
    cpuCores: server.cpuCores,
    isConnectedTo: server.hostname === "home",
    ramUsed: server.ramUsed,
    maxRam: server.maxRam,
    organizationName: "",
    purchasedByPlayer: server.hostname === "home" || server.hostname.startsWith("node"),
    baseDifficulty: server.baseDifficulty,
    hackDifficulty: server.hackDifficulty,
    minDifficulty: server.minDifficulty,
    moneyAvailable: server.moneyAvailable,
    moneyMax: server.moneyMax,
    numOpenPortsRequired: 0,
    openPortCount: 5,
    requiredHackingSkill: server.requiredHackingSkill,
    serverGrowth: server.serverGrowth,
  }
}

export function createBatchNs(sim: BatchSim): BatchNsStub {
  // `NetscriptPort` handle: the in-game code reaches ports through `ns.port.*` now, and the flat
  // `ns.getPortHandle`/`ns.writePort`/... are only kept here for anything still using them.
  const portHandle = (port: number): SimPortHandle => ({
    peek: () => sim.peek(port),
    read: () => sim.read(port),
    write: (value: string) => sim.writePort(port, value),
    tryWrite: (value: string) => {
      sim.writePort(port, value)
      return true
    },
    full: () => false,
    empty: () => sim.peek(port) === EMPTY_PORT_DATA,
    clear: () => sim.clearPort(port),
  })
  return {
    args: [],
    pid: 1,
    getServer: (host) => serverCopy(sim.getServer(host)),
    getPlayer: () => sim.player as unknown as Player,
    getServerMaxRam: (host) => sim.getServer(host).maxRam,
    getServerUsedRam: (host) => sim.getServer(host).ramUsed,
    getServerMoneyAvailable: (host) => sim.getServer(host).moneyAvailable,
    getServerSecurityLevel: (host) => sim.getServer(host).hackDifficulty,
    getServerMinSecurityLevel: (host) => sim.getServer(host).minDifficulty,
    getServerMaxMoney: (host) => sim.getServer(host).moneyMax,
    getScriptRam: (script) => {
      const kind = operationKindOf(script)
      return kind ? sim.scriptRam[kind] : 0
    },
    exec: (script, host, threads = 1, ...args) => sim.exec(script, host, threads, args),
    isRunning: (pid) => sim.isRunning(pid),
    sleep: async (ms) => {
      sim.advance(ms)
      return true
    },
    tprint: () => {},
    print: () => {},
    hackAnalyzeSecurity: (threads, host) => {
      let count = threads
      if (host !== undefined) {
        const percentHacked = calculatePercentMoneyHacked(sim.getServer(host), sim.player)
        if (percentHacked > 0) count = Math.min(count, Math.ceil(1 / percentHacked))
      }
      return SERVER_FORTIFY_AMOUNT * count
    },
    growthAnalyzeSecurity: (threads, host, cores = 1) => {
      let count = threads
      if (host !== undefined) {
        const target = sim.getServer(host)
        const maxThreadsNeeded = Math.ceil(
          numCycleForGrowthCorrected(target, target.moneyMax, target.moneyAvailable, cores, sim.player)
        )
        count = Math.min(count, maxThreadsNeeded)
      }
      return 2 * SERVER_FORTIFY_AMOUNT * count
    },
    clearPort: (port) => sim.clearPort(port),
    getPortHandle: portHandle,
    writePort: (port, value) => sim.writePort(port, value),
    peek: (port) => sim.peek(port),
    readPort: (port) => sim.read(port),
    port: {
      getHandle: portHandle,
      peek: (port) => sim.peek(port),
      read: (port) => sim.read(port),
      write: (port, value) => sim.writePort(port, value),
      tryWrite: (port, value) => {
        sim.writePort(port, value)
        return true
      },
      clear: (port) => sim.clearPort(port),
      isFull: () => false,
      isEmpty: (port) => sim.peek(port) === EMPTY_PORT_DATA,
    },
    formulas: {
      hacking: {
        hackChance: (server, player) => calculateHackingChance(asSimServer(server), asSimPlayer(player)),
        hackPercent: (server, player) => calculatePercentMoneyHacked(asSimServer(server), asSimPlayer(player)),
        hackExp: (server, player) => calculateHackingExpGain(asSimServer(server), asSimPlayer(player)),
        hackTime: (server, player) => calculateHackingTime(asSimServer(server), asSimPlayer(player)) * 1000,
        growTime: (server, player) => calculateGrowTime(asSimServer(server), asSimPlayer(player)) * 1000,
        weakenTime: (server, player) => calculateWeakenTime(asSimServer(server), asSimPlayer(player)) * 1000,
        growThreads: (server, player, targetMoney, cores = 1) =>
          numCycleForGrowthCorrected(
            asSimServer(server),
            targetMoney,
            server.moneyAvailable ?? 0,
            cores,
            asSimPlayer(player)
          ),
        growPercent: (server, threads, player, cores = 1) =>
          calculateServerGrowth(asSimServer(server), threads, asSimPlayer(player), cores),
      },
      skills: { calculateSkill },
    },
    format: {
      number: (n, digits) => formatNumber(n, digits),
      ram: (gb) => `${formatNumber(gb, 2)}GB`,
      time: (ms) => `${formatNumber(ms / 1000, 3)}s`,
      percent: (n, digits = 2) => `${(n * 100).toFixed(digits)}%`,
    },
  }
}

// #endregion

// #region Bench: scenarios

/** Metadata snapshot from `../bitburner-src/src/Server/data/servers.ts` (BitNode 1 values). */
export const SERVER_SPECS: Record<string, ForeignServerSpec> = {
  n00dles: { hostname: "n00dles", hackDifficulty: 1, baseMoney: 70e3, requiredHackingSkill: 1, serverGrowth: 3000 },
  "sigma-cosmetics": {
    hostname: "sigma-cosmetics",
    hackDifficulty: 10,
    baseMoney: 2.3e6,
    requiredHackingSkill: 5,
    serverGrowth: 10,
  },
  joesguns: { hostname: "joesguns", hackDifficulty: 15, baseMoney: 2.5e6, requiredHackingSkill: 10, serverGrowth: 20 },
  "hong-fang-tea": {
    hostname: "hong-fang-tea",
    hackDifficulty: 15,
    baseMoney: 3e6,
    requiredHackingSkill: 30,
    serverGrowth: 20,
  },
  "harakiri-sushi": {
    hostname: "harakiri-sushi",
    hackDifficulty: 15,
    baseMoney: 4e6,
    requiredHackingSkill: 40,
    serverGrowth: 40,
  },
  "nectar-net": {
    hostname: "nectar-net",
    hackDifficulty: 20,
    baseMoney: 2.75e6,
    requiredHackingSkill: 20,
    serverGrowth: 25,
  },
  "max-hardware": {
    hostname: "max-hardware",
    hackDifficulty: 15,
    baseMoney: 10e6,
    requiredHackingSkill: 80,
    serverGrowth: 30,
  },
  phantasy: { hostname: "phantasy", hackDifficulty: 20, baseMoney: 24e6, requiredHackingSkill: 100, serverGrowth: 35 },
  "silver-helix": {
    hostname: "silver-helix",
    hackDifficulty: 30,
    baseMoney: 45e6,
    requiredHackingSkill: 150,
    serverGrowth: 30,
  },
}

/**
 * The world servers that can hold a worker, from `../bitburner-src/src/Server/data/servers.ts`:
 * `[networkLayer, maxRamExponentMin, maxRamExponentMax]`. Only the servers with a `maxRamExponent`
 * are here — the rest are created with `maxRam = 0` and are filtered out of the worker pool by
 * `getNukedServersForBatching`, so a nuked farm is a draw from this table.
 *
 * `initForeignServers` decides both numbers at server-creation time: RAM is
 * `2 ** getRandomIntInclusive(min, max)`, and cores are `getRandomIntInclusive(ceil(layer / 2), layer)`.
 * Nothing about a world server's cores depends on its RAM, which is why a nuked farm ends up with
 * small 8-core hosts next to big 1-core ones.
 */
export const WORLD_SERVER_SHAPE: ReadonlyArray<readonly [layer: number, ramExpMin: number, ramExpMax: number]> = [
  [1, 2, 2], // n00dles
  [1, 4, 4], // foodnstuff
  [1, 4, 4], // sigma-cosmetics
  [1, 4, 4], // joesguns
  [1, 4, 4], // hong-fang-tea
  [1, 4, 4], // harakiri-sushi
  [1, 5, 5], // iron-gym
  [2, 3, 3], // cyber-sec
  [2, 4, 4], // nectar-net
  [2, 5, 5], // zer0
  [2, 5, 5], // max-hardware
  [3, 5, 5], // neo-net
  [3, 5, 5], // phantasy
  [3, 5, 5], // omega-net
  [3, 6, 6], // silver-helix
  [4, 3, 6], // the-hub
  [4, 4, 7], // netlink
  [4, 4, 7], // nite-sec
  [5, 4, 7], // rothman-uni
  [5, 4, 7], // zb-institute
  [5, 4, 6], // summit-uni
  [5, 4, 7], // catalyst
  [5, 4, 8], // the-black-hand
  [6, 4, 7], // lexo-corp
  [6, 4, 6], // rho-construction
  [6, 4, 7], // alpha-ent
  [6, 4, 6], // aevum-police
  [6, 4, 8], // millenium-fitness
  [7, 3, 6], // global-pharm
  [8, 4, 6], // omnia
  [8, 4, 6], // unitalife
  [9, 4, 7], // univ-energy
  [9, 4, 7], // solaris
  [11, 4, 7], // titan-labs
  [11, 4, 6], // microdyne
  [11, 5, 9], // bit-runners
  [12, 7, 11], // fulcrumtech
  [12, 5, 8], // helios
  [12, 4, 7], // new-tokyo-vita-life
  [13, 7, 9], // omnitek
  [13, 4, 4], // the-dark-army
  [14, 5, 9], // blade
  [14, 4, 6], // powerhouse-fitness
]

/**
 * A nuked-server farm built the way `initForeignServers` builds them, so the cores are as uneven as
 * the real thing. Deterministic in `seed`, like the rest of the sim.
 *
 * `minRamGb` drops the hosts too small to be worth much: the shipped threshold search requires a
 * whole batch's four operations to fit inside the *smallest* node (`calculateBatchThreads`), so a
 * pool that still contains n00dles (4 GB) refuses to run at all. That is the honest result of
 * nuking everything; raise the floor to model the useful subset, which is what a real player is
 * forced into.
 */
export function buildWorldFarm(seed: number, count = WORLD_SERVER_SHAPE.length, minRamGb = 0): SimNodeSpec[] {
  const random = mulberry32(seed ^ 0x9e3779b1)
  const pool = WORLD_SERVER_SHAPE.slice(0, Math.max(0, Math.min(count, WORLD_SERVER_SHAPE.length)))
  const nodes: SimNodeSpec[] = []
  for (const [layer, ramExpMin, ramExpMax] of pool) {
    const ramExp = ramExpMin + Math.floor(random() * (ramExpMax - ramExpMin + 1))
    const ram = 2 ** ramExp
    const minCores = Math.ceil(layer / 2)
    const cores = minCores + Math.floor(random() * (layer - minCores + 1))
    if (ram < minRamGb) continue
    nodes.push({ hostname: `world${String(nodes.length).padStart(2, "0")}`, ram, cores })
  }
  return nodes
}

/** Which worker pool the scenario runs on. */
export type FarmMode = "purchased" | "world" | "both"

/**
 * The full farm: home first, then the purchased nodes, the world servers, or both.
 */
export function buildFarm(
  mode: FarmMode,
  home: SimNodeSpec,
  purchased: SimNodeSpec[],
  seed: number,
  worldMinRamGb = 0
): SimNodeSpec[] {
  const nodes = [home]
  if (mode !== "world") nodes.push(...purchased)
  if (mode !== "purchased") nodes.push(...buildWorldFarm(seed, WORLD_SERVER_SHAPE.length, worldMinRamGb))
  return nodes
}

export interface WorldConfig {
  /** Worker hosts; the first is the primary (its core count sizes the thread math), like batch.ts. */
  nodes: SimNodeSpec[]
  homeReserveGb: number
  batchDelay: number
  options: BatchOptions
  seed: number
  /** Where `nodes` came from, for reporting only. */
  farm?: FarmMode
}

export const DEFAULT_WORLD: WorldConfig = {
  nodes: [
    { hostname: "home", ram: 1024, cores: 8 },
    { hostname: "node00", ram: 512, cores: 1 },
    { hostname: "node01", ram: 512, cores: 1 },
    { hostname: "node02", ram: 512, cores: 1 },
    { hostname: "node03", ram: 512, cores: 1 },
    { hostname: "node04", ram: 512, cores: 1 },
    { hostname: "node05", ram: 512, cores: 1 },
  ],
  homeReserveGb: DEFAULT_BATCH_OPTIONS.homeReserveGb,
  batchDelay: DEFAULT_BATCH_OPTIONS.batchDelay,
  options: DEFAULT_BATCH_OPTIONS,
  seed: 20260101,
}

export interface ScenarioSpec {
  /** Target hostname from SERVER_SPECS. */
  target: string
  playerHackLevel: number
  /** Start the target at 50% money and max security instead of prepped, then prep it for real. */
  prep?: boolean
  /** A target that is not in SERVER_SPECS (the stock bench brings its company servers). */
  serverSpec?: ForeignServerSpec
}

export const DEFAULT_SCENARIOS: ScenarioSpec[] = [
  { target: "n00dles", playerHackLevel: 50 },
  { target: "sigma-cosmetics", playerHackLevel: 100 },
  { target: "joesguns", playerHackLevel: 200 },
  { target: "hong-fang-tea", playerHackLevel: 300 },
  { target: "harakiri-sushi", playerHackLevel: 400 },
  { target: "nectar-net", playerHackLevel: 200 },
  { target: "max-hardware", playerHackLevel: 500 },
  { target: "phantasy", playerHackLevel: 600 },
  { target: "silver-helix", playerHackLevel: 1000 },
  { target: "joesguns", playerHackLevel: 200, prep: true },
]

export interface PrepComparison {
  predictedTime: number
  actualTime: number
  iterations: number
  /** First iteration where the executed state drifted from the script's own dry-run prediction. */
  firstMismatch?: {
    iteration: number
    timeDiff: number
    moneyDiff: number
    secDiff: number
  }
}

export interface ScenarioResult {
  spec: ScenarioSpec
  moneyMax: number
  minDifficulty: number
  /** Money-left threshold picked by the same search findBestTarget uses. */
  threshold: number
  hackThreads: number
  wkn1Threads: number
  growThreads: number
  wkn2Threads: number
  /** HGW's single weaken (0 for HWGW). */
  wknThreads: number
  totalBatchRam: number
  weakenTime: number
  effectiveBatchDelay: number
  /** 4 for HWGW, 3 for HGW. */
  operationsPerBatch: number
  batches: number
  completeBatches: number
  predictedCycleTime: number
  actualCycleTime: number
  /** Summed per-batch steal of the placed hack threads — what the script prints as the cycle income. */
  predictedCycleMoney: number
  /**
   * `hackChance` at min security: the fraction of those hacks that land. `hackChance` is
   * `skillChance × (100 - minDifficulty)/100`, so it is below 1 even when the target is prepped.
   */
  hackChance: number
  /** `predictedCycleMoney × hackChance` — the money a cycle earns on average, which is what to show. */
  expectedCycleMoney: number
  /** What the launched hack threads really take per batch: threads × hackPercent × moneyMax. */
  achievableCycleMoney: number
  actualCycleMoney: number
  endMoney: number
  endSecurity: number
  prep?: PrepComparison
  stats: SimStats
  playerLevelBefore: number
  playerLevelAfter: number
  /** Which fixes were on for this run. */
  flags: BenchFlags
  /** Effective options (base options + flags). */
  options: BatchOptions
  /** Target money/security after every landed batch operation, cycle time on the x axis. */
  samples: SimSample[]
  /** First operations in completion order, for `--verbose`. */
  timeline: SimOp[]
}

/**
 * What the page and the CLI toggle. The three model fixes the bench found are now simply how the
 * pipeline works, so what is left is the two strategy choices: the batch shape and whether each op is
 * sized for the host that will run it.
 */
export interface BenchFlags {
  /** `batchStrategy: "hgw"`: hack, grow, one weaken, on a three-delay cycle. */
  hgw: boolean
  /** `threadPlacement: "perHost"`: rescale grow/weaken to the cores of the host that runs them. */
  perHostThreads: boolean
}

export interface FlagSpec {
  key: keyof BenchFlags
  label: string
  detail: string
}

export const FLAG_SPECS: FlagSpec[] = [
  {
    key: "hgw",
    label: "HGW (one weaken)",
    detail:
      "batchStrategy: hgw. hack -> grow -> weaken, with the single weaken removing both security increases. One operation fewer per batch and a three-delay cycle instead of four, but the grow runs while the hack's security is still up, so it needs more threads.",
  },
  {
    key: "perHostThreads",
    label: "size each op for its host",
    detail:
      "threadPlacement: perHost. The thread math sizes for the weakest worker, so an op placed on a stronger host over-delivers; this rescales each grow/weaken op to the cores of the host that runs it, which is what the game actually applies. Exact up to rounding, because both effects are linear in threads x getCoreBonus(cores); hack is never rescaled.",
  },
]

/** The shipped defaults: HGW batches, sized for the host that runs each op. */
export const SHIPPED_DEFAULTS: BenchFlags = { hgw: true, perHostThreads: true }

/** `BatchOptions` with the flags applied on top of the world's base options. */
export function optionsFor(base: BatchOptions, flags: BenchFlags): BatchOptions {
  return {
    ...base,
    batchStrategy: flags.hgw ? "hgw" : "hwgw",
    threadPlacement: flags.perHostThreads ? "perHost" : "ram",
  }
}

/** `sumBatchWorkerRam` + node limits, from ramUtils.ts. */
function ramBudget(sim: BatchSim, nodes: string[], homeReserveGb: number) {
  const effective = nodes.map((node) => {
    const ram = sim.getServer(node).maxRam
    return node === "home" ? Math.max(0, ram - Math.min(ram, homeReserveGb)) : ram
  })
  return {
    totalMaxRam: effective.reduce((sum, ram) => sum + ram, 0),
    nodeRamLimit: Math.min(...effective),
  }
}

/** A simulated world: the farm, the fake NS and the target server, before any batch runs. */
export interface BatchWorld {
  sim: BatchSim
  ns: NS
  targetName: string
}

/** Build the simulated network for a scenario. Exposed so debug harnesses can hook `sim.trace`. */
export function createWorld(spec: ScenarioSpec, world: WorldConfig): BatchWorld {
  const sim = new BatchSim(spec.playerHackLevel, world.seed)
  for (const node of world.nodes) sim.addNode(node)

  const serverSpec = spec.serverSpec ?? SERVER_SPECS[spec.target]
  if (!serverSpec) throw new Error(`unknown target '${spec.target}'`)
  const target = createForeignServer(serverSpec)
  if (spec.prep) {
    target.moneyAvailable = target.moneyMax * 0.5
    target.hackDifficulty = target.baseDifficulty
  } else {
    target.moneyAvailable = target.moneyMax
    target.hackDifficulty = target.minDifficulty
  }
  sim.addServer(target)
  return { sim, ns: createBatchNs(sim) as unknown as NS, targetName: target.hostname }
}

/** Hooks for debug harnesses; the CLI passes nothing. */
export interface ScenarioHooks {
  /** Called once the simulated farm exists, before any batch runs. */
  onWorld?: (world: BatchWorld) => void
}

/** Run the batch pipeline for one scenario against a fresh simulation, mirroring batch.ts. */
export async function runScenario(
  spec: ScenarioSpec,
  world: WorldConfig,
  flags: BenchFlags = SHIPPED_DEFAULTS,
  hooks: ScenarioHooks = {}
): Promise<ScenarioResult> {
  const batchWorld = createWorld(spec, world)
  const { sim, ns, targetName } = batchWorld
  hooks.onWorld?.(batchWorld)
  const nodes = world.nodes.map((node) => node.hostname)
  const playerLevelBefore = sim.player.skills.hacking
  const options = optionsFor(world.options, flags)

  let prep: PrepComparison | undefined
  if (spec.prep) {
    const predicted = await prepareServerMultiNode(ns, nodes, targetName, { dryRun: true, options })
    const prepStart = sim.now
    const executed = await prepareServerMultiNode(ns, nodes, targetName, { dryRun: false, options })
    const mismatch = executed.iterationDetails.findIndex((iteration, index) => {
      const guess = predicted.iterationDetails[index]
      return !guess || Math.abs(iteration.moneyAfter - guess.moneyAfter) > 1
    })
    const guess = mismatch >= 0 ? predicted.iterationDetails[mismatch] : undefined
    const actual = mismatch >= 0 ? executed.iterationDetails[mismatch] : undefined
    prep = {
      predictedTime: predicted.totalTime,
      actualTime: sim.now - prepStart,
      iterations: executed.iterationDetails.length,
      firstMismatch:
        guess && actual
          ? {
              iteration: guess.iteration,
              timeDiff: actual.time - guess.time,
              moneyDiff: actual.moneyAfter - guess.moneyAfter,
              secDiff: actual.secAfter - guess.secAfter,
            }
          : undefined,
    }
  }

  const server = sim.getServer(targetName)
  server.moneyAvailable = server.moneyMax
  server.hackDifficulty = server.minDifficulty
  const player = sim.player as unknown as Player

  const { totalMaxRam, nodeRamLimit } = ramBudget(sim, nodes, world.homeReserveGb)
  const myCores = getThreadMathCores(ns, nodes)

  const analysis = analyzeServerThresholds(ns, serverCopy(server), {
    totalMaxRam,
    nodeRamLimit,
    myCores,
    batchDelay: world.batchDelay,
    nodes,
    prepTime: prep?.predictedTime ?? 0,
    batchCycles: 10,
    player,
    hackScriptRam: sim.scriptRam.hack,
    weakenScriptRam: sim.scriptRam.weaken,
    growScriptRam: sim.scriptRam.grow,
    options,
  })

  const config = {
    target: targetName,
    server: serverCopy(server),
    player,
    hackThreshold: analysis.optimalThreshold,
    batchDelay: world.batchDelay,
    myCores,
    nodes,
    totalMaxRam,
    ramThreshold: options.ramThreshold,
    nodeRamLimit,
    options,
    usePorts: true,
    whileAsleep: async (ms: number) => {
      sim.advance(ms)
    },
  }

  const threads = calculateBatchThreads(ns, config)
  const timings = calculateBatchTimings(ns, config.server, player, world.batchDelay, options.batchStrategy)
  // The pipeline asks the packer how many batches fit rather than dividing the RAM, so the bench
  // plans the same way: `batches` is what will run, and `completeBatches` matches unless RAM moved.
  const plan = await planBatches(ns, config, threads, timings)
  const batches = plan.completeBatches

  const predictedCycleTime = predictCycleTime(timings, batches)
  sim.trackTarget(targetName)
  const batchStart = sim.now
  const { completeBatches, actualHackIncome, predictedHackIncome } = await executeBatches(
    ns,
    config,
    threads,
    timings,
    plan.completeBatches
  )
  const actualCycleTime = sim.now - batchStart
  sim.sampleTarget(targetName, "start")

  // What the landed hacks could take at full money (threads x hackPercent x moneyMax, per op), so
  // the gap to `actualCycleMoney` is exactly "was the target grown back in time".
  sim.stats.collected = actualHackIncome
  const stats = { ...sim.stats }
  // The chance the plan is made with: the target at min security, the player at the start of the
  // cycle. The roll itself uses the live values at landing time.
  const hackChance = calculateHackingChance({ ...server, hackDifficulty: server.minDifficulty }, {
    skills: { hacking: playerLevelBefore },
    mults: { hacking_chance: sim.player.mults.hacking_chance },
  } as unknown as SimPlayer)

  return {
    spec,
    moneyMax: server.moneyMax,
    minDifficulty: server.minDifficulty,
    threshold: threads.actualThreshold,
    hackThreads: threads.hackThreads,
    wkn1Threads: threads.wkn1Threads,
    growThreads: threads.growThreads,
    wkn2Threads: threads.wkn2Threads,
    wknThreads: threads.wknThreads,
    totalBatchRam: threads.totalBatchRam,
    weakenTime: timings.weakenTime,
    effectiveBatchDelay: timings.effectiveBatchDelay,
    operationsPerBatch: timings.operationsPerBatch,
    batches,
    completeBatches,
    predictedCycleTime,
    actualCycleTime,
    predictedCycleMoney: predictedHackIncome,
    hackChance,
    expectedCycleMoney: predictedHackIncome * hackChance,
    achievableCycleMoney: stats.potential,
    actualCycleMoney: actualHackIncome,
    endMoney: sim.getServer(targetName).moneyAvailable,
    endSecurity: sim.getServer(targetName).hackDifficulty,
    prep,
    stats,
    playerLevelBefore,
    playerLevelAfter: sim.player.skills.hacking,
    flags,
    options,
    samples: downsample(sim.samples, batchStart),
    timeline: sim.completedOps.slice(0, 40).map((op) => ({ ...op })),
  }
}

/** Rebase the samples onto the cycle's start and thin them out when there are very many. */
function downsample(
  samples: { t: number; money: number; security: number; kind: OperationKind | "start" }[],
  origin: number,
  limit = 3000
): SimSample[] {
  const stride = Math.max(1, Math.ceil(samples.length / limit))
  const out: SimSample[] = []
  for (let index = 0; index < samples.length; index += stride) {
    const sample = samples[index]!
    out.push({ t: sample.t - origin, money: sample.money, security: sample.security, kind: sample.kind })
  }
  const last = samples[samples.length - 1]
  if (last && out[out.length - 1]?.t !== last.t - origin) {
    out.push({ t: last.t - origin, money: last.money, security: last.security, kind: last.kind })
  }
  return out
}

/** An invariant the batch scripts are supposed to guarantee; each one is a bug when it breaks. */
export interface Check {
  label: string
  ok: boolean
  detail: string
  /** "pipeline" breaks the sim outright; "model" means the script's prediction does not hold. */
  kind: "pipeline" | "model"
}

function fmtCheck(label: string, kind: Check["kind"], ok: boolean, detail: string): Check {
  return { label, ok, detail, kind }
}

/**
 * Pipeline checks must pass: they only fail when the batch code and the game model disagree about
 * what happened (refused execs, lost reports, cycle time blowing past the prediction).
 */
export function pipelineChecks(result: ScenarioResult): Check[] {
  const overrun = result.actualCycleTime - result.predictedCycleTime
  // The collector polls, so the measured cycle overshoots by up to one drain interval; allow two.
  const tolerance = 2 * getPortDrainIntervalMs(result.operationsPerBatch * result.effectiveBatchDelay)
  const lostToPort = result.actualCycleMoney - (result.stats.stolen - result.stats.droppedValue)

  return [
    fmtCheck(
      "every exec started",
      "pipeline",
      result.stats.execFailures === 0,
      `${result.stats.execFailures} refused of ${result.stats.execs} (no RAM or missing host)`
    ),
    fmtCheck(
      "at least one batch ran",
      "pipeline",
      result.completeBatches > 0,
      `${result.completeBatches} of ${result.batches} planned fit the nodes`
    ),
    // The plan is a placement dry run, so this only fires when the farm changed between the plan and
    // the exec — another script grabbing RAM, or a node losing root. That is the machinery the exact
    // plan is allowed to rely on.
    fmtCheck(
      "every planned batch ran",
      "pipeline",
      result.completeBatches === result.batches,
      `${result.completeBatches} of ${result.batches} planned batches were placed and run`
    ),
    fmtCheck(
      "cycle time within prediction",
      "pipeline",
      overrun <= tolerance,
      `${(overrun / 1000).toFixed(3)}s over ${(result.predictedCycleTime / 1000).toFixed(3)}s (+${(
        tolerance / 1000
      ).toFixed(3)}s allowed)`
    ),
    fmtCheck(
      "income collected == income stolen",
      "pipeline",
      Math.abs(lostToPort) <= Math.max(result.stats.stolen * 1e-9, 1),
      `${formatNumber(result.actualCycleMoney)} collected of ${formatNumber(result.stats.stolen)} stolen` +
        (result.stats.portDrops ? `, ${result.stats.portDrops} reports dropped by a full port` : "")
    ),
  ]
}

/**
 * Model checks compare the script's own prediction with what the simulation did: the target should
 * come back to max money and min security, and the predicted income should be the achieved one.
 *
 * Income is compared with `achievableCycleMoney` (per landed hack: threads × hackPercent × moneyMax)
 * instead of `moneyMax × (1 - threshold)`, because the script's number ignores the thread floor —
 * that gap is the separate "prediction reachable" check.
 */
export function modelChecks(result: ScenarioResult): Check[] {
  const moneyShort = result.moneyMax - result.endMoney
  const landed = result.stats.hacks ? result.stats.hackSuccesses / result.stats.hacks : 1
  const reachable = result.achievableCycleMoney
  const delta = result.actualCycleMoney - reachable
  const predictedForLandedHacks = result.predictedCycleMoney * landed

  return [
    fmtCheck(
      "target back at max money",
      "model",
      moneyShort <= result.moneyMax * 1e-6,
      `missing ${formatNumber(moneyShort)} of ${formatNumber(result.moneyMax)}`
    ),
    fmtCheck(
      "target back at min security",
      "model",
      result.endSecurity - result.minDifficulty <= 1e-6,
      `+${(result.endSecurity - result.minDifficulty).toFixed(4)} above ${result.minDifficulty}`
    ),
    fmtCheck(
      "income matches what the threads took",
      "model",
      Math.abs(delta) <= Math.max(reachable * 0.01, 1),
      `${formatNumber(result.actualCycleMoney)} vs ${formatNumber(reachable)} at full money` +
        ` (${((delta / Math.max(reachable, 1)) * 100).toFixed(2)}%, ${result.stats.hackSuccesses}/${result.stats.hacks} hacks landed)`
    ),
    fmtCheck(
      "prediction reachable by the chosen threads",
      "model",
      // 3%: executeBatches recomputes the hack threads per batch against the predicted XP growth,
      // so the first batch's count overstates the rest by a couple of percent. The threshold floor
      // this check is for is much larger (up to 10%). Failed hacks skip a batch's share, so compare
      // against the same number of landed hacks.
      result.achievableCycleMoney >= predictedForLandedHacks * 0.97,
      `${formatNumber(result.predictedCycleMoney)} predicted, ${formatNumber(
        result.achievableCycleMoney
      )} reachable — moneyMax x (1 - threshold) is not what the floored threads take`
    ),
  ]
}

export function checkScenario(result: ScenarioResult): Check[] {
  return [...pipelineChecks(result), ...modelChecks(result)]
}

// #endregion
