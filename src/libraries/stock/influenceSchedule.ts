/**
 * Batcher side of stock influence: which company server to run the next batch cycle on.
 *
 * A stock-flagged hack or grow moves a company's hidden forecast target by 0.1 with probability
 * (money moved / max money), so a batch cycle delivers `batches x share stolen x hack chance`
 * expected events — the same quantity the batcher already maximises as money per second, divided by
 * the server's max money. The trader says which way each server should be pushed (influence.ts);
 * this module turns that and the batcher's own target analysis into a choice of target.
 *
 * The target has to travel about 50 points to reach its limit, 500 events, and only then does the
 * forecast sit at 95% or 5%. Half-pushed companies earn little, so the farm works on one company at
 * a time until it is pinned, then comes back often enough to hold it against the target's own random
 * walk, and spends what is left on the next company.
 *
 * No `ns.stock` calls here: the batcher imports this without paying for the stock API.
 */

import { NS } from "@ns"
import { STOCK_INFLUENCE_PORT } from "@/libraries/ports.js"
import { STOCK_VOLATILITY_MID, stockSymbolOfHost } from "./stockServers.js"

/** Same values as influence.ts; repeated so this file does not import the trader. */
const PINNED_KEY = "#pinned"
const FLIP_AT_KEY = "#flipAt"
const VOLATILITY_KEY = "#vol"
const CAPACITY_KEY = "#cap"
const NET_WORTH_KEY = "#worth"
/** Seconds in a market cycle: 75 updates of 6 s. */
const MARKET_CYCLE_SECONDS = 450

export type InfluenceSide = "long" | "short"

/** The trader's broadcast as the batcher reads it. */
export interface InfluenceRequest {
  sides: Record<string, InfluenceSide>
  pinned: ReadonlySet<string>
  /**
   * When the market can next flip forecasts, in seconds on the clock `pick` is called with
   * (`Date.now() / 1000` in game), or undefined when the trader does not know.
   */
  flipAt?: number
  /** Per server, when the trader says: the stock's volatility per update. */
  volatility: Record<string, number>
  /** Per server, when the trader says: the dollars its share cap can hold. */
  capacity: Record<string, number>
  /** The trader's net worth, when it says. */
  netWorth?: number
}

/** Parse the broadcast; null when the trader is not running or wants nothing pushed. */
export function parseStockInfluence(message: unknown): InfluenceRequest | null {
  if (typeof message !== "string" || message === "NULL PORT DATA") return null
  let parsed: unknown
  try {
    parsed = JSON.parse(message)
  } catch {
    return null
  }
  if (typeof parsed !== "object" || parsed === null) return null
  const sides: Record<string, InfluenceSide> = {}
  let pinned: string[] = []
  let flipAt: number | undefined
  let netWorth: number | undefined
  const volatility: Record<string, number> = {}
  const capacity: Record<string, number> = {}
  const perHost = (value: unknown, into: Record<string, number>) => {
    if (typeof value !== "object" || value === null) return
    for (const [host, amount] of Object.entries(value)) {
      if (typeof amount === "number" && Number.isFinite(amount) && amount > 0) into[host] = amount
    }
  }
  for (const [key, value] of Object.entries(parsed)) {
    if (key === PINNED_KEY) {
      if (Array.isArray(value)) pinned = value.filter((host): host is string => typeof host === "string")
    } else if (key === VOLATILITY_KEY) {
      perHost(value, volatility)
    } else if (key === CAPACITY_KEY) {
      perHost(value, capacity)
    } else if (key === NET_WORTH_KEY) {
      if (typeof value === "number" && Number.isFinite(value) && value > 0) netWorth = value
    } else if (key === FLIP_AT_KEY) {
      if (typeof value === "number" && Number.isFinite(value)) flipAt = value / 1000
    } else if (value === "long" || value === "short") {
      sides[key] = value
    }
  }
  if (Object.keys(sides).length === 0) return null
  return { sides, pinned: new Set(pinned), flipAt, volatility, capacity, netWorth }
}

export function readStockInfluence(ns: NS): InfluenceRequest | null {
  return parseStockInfluence(ns.port.peek(STOCK_INFLUENCE_PORT))
}

/** A company server the batcher could run a cycle on. */
export interface InfluenceCandidate {
  host: string
  symbol: string
  side: InfluenceSide
  /** Expected stock-flagged events per second with the whole farm batching this server. */
  eventsPerSecond: number
  /** What a pinned forecast is worth: the stock's volatility. */
  weight: number
  /** Money-left threshold the batcher's analysis picked for this server. */
  hackThreshold: number
  /** Seconds one batch cycle takes, launch to last landing. */
  cycleSeconds: number
}

/** What the batcher's target analysis knows about one server (findBestTarget's ServerProfitability). */
export interface AnalysedServer {
  serverName: string
  moneyMax: number
  weakenTime: number
  optimalThreshold: number
  moneyPerSecondPrepped: number
  /** Milliseconds one batch cycle takes at that threshold; the weaken time when unknown. */
  cycleTime?: number
}

/**
 * How slow a server may be. Every worker of a cycle reads its flag at launch, so a cycle that takes
 * minutes keeps pushing the old way after a market flip. When the trader says when the next flip
 * can happen, a cycle only has to fit before it; when it does not, only fast servers are used.
 */
export const INFLUENCE_MAX_WEAKEN_MS = 120_000
export const INFLUENCE_MAX_WEAKEN_MS_TIMED = 400_000
/** Slack between a cycle's predicted end and the flip: launch overhead, and timers running late. */
const flipMargin = (cycleSeconds: number) => 3 + 0.05 * cycleSeconds

/** The company servers among the analysed targets, with their event rates. */
export function influenceCandidates(
  request: InfluenceRequest,
  servers: readonly AnalysedServer[],
  hackChance: (host: string) => number,
  maxWeakenMs = request.flipAt !== undefined ? INFLUENCE_MAX_WEAKEN_MS_TIMED : INFLUENCE_MAX_WEAKEN_MS
): InfluenceCandidate[] {
  const candidates: InfluenceCandidate[] = []
  for (const server of servers) {
    const side = request.sides[server.serverName]
    const symbol = stockSymbolOfHost(server.serverName)
    if (!side || !symbol) continue
    if (!(server.moneyMax > 0) || server.weakenTime > maxWeakenMs) continue
    const cycleSeconds = (server.cycleTime ?? server.weakenTime) / 1000
    let eventsPerSecond = (server.moneyPerSecondPrepped * hackChance(server.serverName)) / server.moneyMax
    if (!(eventsPerSecond > 0)) continue
    // A slow server only gets as many cycles as fit between two flips, not back-to-back ones.
    if (request.flipAt !== undefined && cycleSeconds > 0) {
      const usable = MARKET_CYCLE_SECONDS - flipMargin(cycleSeconds)
      const cycles = Math.floor(usable / cycleSeconds)
      if (cycles < 1) continue
      eventsPerSecond = Math.min(eventsPerSecond, (cycles * eventsPerSecond * cycleSeconds) / MARKET_CYCLE_SECONDS)
    }
    candidates.push({
      host: server.serverName,
      symbol,
      side,
      eventsPerSecond,
      weight: STOCK_VOLATILITY_MID[symbol] ?? 1,
      hackThreshold: server.optimalThreshold,
      cycleSeconds,
    })
  }
  return candidates
}

export interface InfluenceScheduleOptions {
  /** Events that count as "pinned": 50 points of travel plus what the target wanders meanwhile. */
  pinEvents: number
  /** Events per second a pinned company needs to stay pinned. */
  holdEventsPerSecond: number
  /** A pinned company is revisited at least this often, however many events the last visit delivered. */
  holdGapSeconds: number
  /** Do not start pinning a company that would take longer than this with the whole farm. */
  maxPinSeconds: number
  /** Share of the farm's time that holding pinned companies may take before new pins stop. */
  maxHoldShare: number
}

export const DEFAULT_INFLUENCE_SCHEDULE: InfluenceScheduleOptions = {
  pinEvents: 550,
  holdEventsPerSecond: 0.05,
  holdGapSeconds: 120,
  maxPinSeconds: 4 * 3600,
  maxHoldShare: 0.8,
}

interface TargetRecord {
  /** Events delivered while pinning. */
  delivered: number
  pinned: boolean
  /** Seconds, on the caller's clock. */
  lastServed: number
  lastEvents: number
}

export interface InfluenceTargetStatus {
  host: string
  symbol: string
  side: InfluenceSide
  eventsPerSecond: number
  delivered: number
  state: "pinned" | "pinning" | "waiting" | "too slow"
}

/**
 * Chooses the server for each batch cycle. Time is whatever clock the caller uses, in seconds; the
 * bench drives it with simulated time.
 */
export class InfluenceScheduler {
  private readonly records = new Map<string, TargetRecord>()
  private readonly options: InfluenceScheduleOptions

  constructor(options: Partial<InfluenceScheduleOptions> = {}) {
    this.options = { ...DEFAULT_INFLUENCE_SCHEDULE, ...options }
  }

  private record(host: string): TargetRecord {
    let record = this.records.get(host)
    if (!record) {
      record = { delivered: 0, pinned: false, lastServed: -Infinity, lastEvents: 0 }
      this.records.set(host, record)
    }
    return record
  }

  /** Take over what the trader can see: a forecast already at its extreme needs no more pinning. */
  private adopt(request: InfluenceRequest | null): void {
    for (const host of request?.pinned ?? []) this.record(host).pinned = true
  }

  /** When a pinned company is due its next visit. */
  private dueAt(record: TargetRecord): number {
    const covered = record.lastEvents / this.options.holdEventsPerSecond
    return record.lastServed + Math.min(this.options.holdGapSeconds, covered)
  }

  private holdShare(candidates: readonly InfluenceCandidate[]): number {
    // Not named `share`: the game's RAM analysis charges for `ns.share` on any identifier of that name.
    let fraction = 0
    for (const candidate of candidates) {
      if (this.record(candidate.host).pinned) fraction += this.options.holdEventsPerSecond / candidate.eventsPerSecond
    }
    return fraction
  }

  /** Is this unpinned company worth starting (or continuing) with the time holding leaves over? */
  private pinnable(candidate: InfluenceCandidate, holdShare: number): boolean {
    const withThis = holdShare + this.options.holdEventsPerSecond / candidate.eventsPerSecond
    if (withThis > this.options.maxHoldShare) return false
    const remaining = Math.max(0, this.options.pinEvents - this.record(candidate.host).delivered)
    return remaining / (candidate.eventsPerSecond * (1 - holdShare)) <= this.options.maxPinSeconds
  }

  /** The server for the next cycle, or null when no company server is worth batching. */
  pick(
    candidates: readonly InfluenceCandidate[],
    now: number,
    request: InfluenceRequest | null = null
  ): InfluenceCandidate | null {
    this.adopt(request)
    // A cycle that would land past the next possible flip is not launched: 45% of the time it
    // would push a pinned target off its limit. A flip time already in the past is old news.
    const flipAt = request?.flipAt
    if (flipAt !== undefined && flipAt > now) {
      candidates = candidates.filter((c) => now + c.cycleSeconds + flipMargin(c.cycleSeconds) <= flipAt)
    }
    if (candidates.length === 0) return null

    // 1. Hold what is pinned: the most overdue first.
    let due: InfluenceCandidate | null = null
    let dueBy = 0
    for (const candidate of candidates) {
      const record = this.record(candidate.host)
      if (!record.pinned) continue
      const overdue = (now - this.dueAt(record)) * candidate.weight
      if (overdue >= 0 && (due === null || overdue > dueBy)) {
        due = candidate
        dueBy = overdue
      }
    }
    if (due) return due

    // 2. Pin the next company: one already started first, then the best value per second.
    const holdShare = this.holdShare(candidates)
    let next: InfluenceCandidate | null = null
    let nextScore = -1
    for (const candidate of candidates) {
      const record = this.record(candidate.host)
      if (record.pinned || !this.pinnable(candidate, holdShare)) continue
      const score = (record.delivered > 0 ? 1e6 : 1) * candidate.weight * candidate.eventsPerSecond
      if (score > nextScore) {
        next = candidate
        nextScore = score
      }
    }
    if (next) return next

    // 3. Nothing left to pin: spend the spare cycles tightening the pinned ones, least recent first.
    let spare: InfluenceCandidate | null = null
    for (const candidate of candidates) {
      const record = this.record(candidate.host)
      if (!record.pinned) continue
      if (spare === null || record.lastServed < this.record(spare.host).lastServed) spare = candidate
    }
    if (spare) return spare

    // 4. A farm too small to pin anything still moves the best company's forecast part of the way,
    // as long as it is not hopeless: a quarter of the travel within the time limit.
    let best: InfluenceCandidate | null = null
    for (const candidate of candidates) {
      if (candidate.eventsPerSecond * this.options.maxPinSeconds < this.options.pinEvents / 4) continue
      if (best === null || candidate.weight * candidate.eventsPerSecond > best.weight * best.eventsPerSecond) {
        best = candidate
      }
    }
    return best
  }

  /** Report a finished cycle: `events` expected stock-flagged events landed on `host`. */
  recordCycle(host: string, events: number, now: number): void {
    const record = this.record(host)
    record.lastServed = now
    record.lastEvents = events
    if (!record.pinned) {
      record.delivered += events
      if (record.delivered >= this.options.pinEvents) record.pinned = true
    }
  }

  /** One row per candidate for the batcher's Targets tab, best rate first. */
  status(candidates: readonly InfluenceCandidate[]): InfluenceTargetStatus[] {
    const holdShare = this.holdShare(candidates)
    return [...candidates]
      .sort((a, b) => b.weight * b.eventsPerSecond - a.weight * a.eventsPerSecond)
      .map((candidate) => {
        const record = this.record(candidate.host)
        const state = record.pinned
          ? "pinned"
          : !this.pinnable(candidate, holdShare)
            ? "too slow"
            : record.delivered > 0
              ? "pinning"
              : "waiting"
        return {
          host: candidate.host,
          symbol: candidate.symbol,
          side: candidate.side,
          eventsPerSecond: candidate.eventsPerSecond,
          delivered: record.delivered,
          state,
        }
      })
  }
}
