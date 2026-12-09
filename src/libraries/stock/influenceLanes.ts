/**
 * Concurrent stock influence: split the farm's RAM across company servers that are batched at the
 * same time, one lane each.
 *
 * The one-at-a-time scheduler (influenceSchedule.ts) gives a single company the whole farm per
 * cycle. A large farm pins a cheap company in seconds and then waits on servers whose cycles take
 * minutes, one after the other, while the companies already pinned need almost nothing to stay
 * pinned. Here the pinned ones keep a small hold lane each and the rest of the farm pins the others.
 *
 * What a lane of a given size delivers comes from the batcher's own threshold search (the caller
 * passes it in as a curve), and what a pin is worth from the trader: volatility times the dollars
 * the company's share cap can hold, capped by the net worth (`#vol`, `#cap`, `#worth`). The split:
 *
 * 1. Hold every pinned company, best value per GB first: a hold is cheap and protects a pin that
 *    took hundreds of nudges to build.
 * 2. Pin the rest one RAM step at a time, each step to the company where it buys the most value per
 *    missing nudge times the nudges it adds, per GB. Nudges are close to linear in RAM, so that pins
 *    the best company at full speed, then the next (finishing the most valuable work first); a
 *    server that stops scaling leaves the rest to the next one.
 * 3. RAM no pin can use tightens the holds.
 *
 * No `ns` calls here, so the batcher and the bench share it.
 */

import type { InfluenceRequest, InfluenceSide } from "./influenceSchedule.js"

/** What one lane of a given size delivers on one server. */
export interface LaneRate {
  /** Expected stock-flagged events per second. */
  eventsPerSecond: number
  /** Seconds from launch to the last landing. */
  cycleSeconds: number
  /** Money-left threshold the threshold search picked at this size. */
  hackThreshold: number
}

/** A company server that could get a lane. `rateAt(ram)` is null when nothing fits that RAM. */
export interface LaneCandidate {
  host: string
  symbol: string
  side: InfluenceSide
  /** The share of a held position a pin here earns per update (the stock's volatility). */
  volatility: number
  /** Dollars the stock's share cap can hold; Infinity when unknown. */
  capacity: number
  rateAt: (ramGb: number) => LaneRate | null
}

export interface LaneOptions {
  /** Expected events per second that keep a pinned target at its limit. */
  holdEventsPerSecond: number
  /** Events from a fresh side to the limit: 50 points of travel, or 100 after a price cap. */
  pinEvents: number
  /** A pin should take about this long; its lane is sized for it. */
  pinSeconds: number
  /** Do not start a pin that this farm cannot finish within this long. */
  maxPinSeconds: number
  /** Smallest lane, in GB. */
  minLaneGb: number
  /** Longest cycle a lane may run: it has to fit between two possible market flips. */
  maxCycleSeconds: number
  /**
   * Pins are worth having while their share caps together hold up to this many times the net
   * worth; past it a pin only pays once the account grows, so it gets RAM nothing better wants.
   */
  netWorthCover: number
}

export const DEFAULT_LANE_OPTIONS: LaneOptions = {
  holdEventsPerSecond: 0.02,
  pinEvents: 350,
  pinSeconds: 900,
  maxPinSeconds: 4 * 3600,
  minLaneGb: 64,
  maxCycleSeconds: 420,
  netWorthCover: 1.5,
}

/** RAM sizes a lane can have: powers of sqrt(2) from `minLaneGb`, plus the whole farm. */
export function laneLevels(totalRamGb: number, minLaneGb: number): number[] {
  const levels: number[] = []
  for (let ram = minLaneGb; ram < totalRamGb; ram *= Math.SQRT2) levels.push(Math.floor(ram))
  if (totalRamGb >= minLaneGb) levels.push(Math.floor(totalRamGb))
  return levels
}

export interface LaneAllocation {
  host: string
  ramGb: number
  rate: LaneRate
  /** Why it has a lane: holding a pin, building one, or spare RAM. */
  role: "hold" | "pin"
}

/** A market cycle is 75 updates of 6 s; an estimate moving on by more than half of that is a new cycle. */
const CYCLE_JUMP_SECONDS = 225

/** Pin progress per server, kept by whoever runs the lanes. */
export class LaneTracker {
  private readonly sides = new Map<string, InfluenceSide>()
  private readonly delivered = new Map<string, number>()
  private trusted = new Set<string>()
  private flipAt: number | undefined

  constructor(private readonly options: LaneOptions = DEFAULT_LANE_OPTIONS) {}

  /**
   * Take in a new broadcast. A side that changed starts its pin over, unless the change came with a
   * market flip (the trader's next-flip estimate jumped a cycle ahead) or the trader still calls it
   * pinned: a flip mirrors the hidden target along with the forecast, so the progress carries over.
   */
  observe(request: InfluenceRequest): void {
    this.trusted = new Set(request.pinned)
    const cycled =
      request.flipAt !== undefined && this.flipAt !== undefined && request.flipAt > this.flipAt + CYCLE_JUMP_SECONDS
    this.flipAt = request.flipAt
    for (const [host, side] of Object.entries(request.sides)) {
      const before = this.sides.get(host)
      if (before !== undefined && before !== side && !cycled && !request.pinned.has(host)) this.delivered.set(host, 0)
      this.sides.set(host, side)
    }
  }

  record(host: string, events: number): void {
    this.delivered.set(host, (this.delivered.get(host) ?? 0) + events)
  }

  deliveredSinceSideChange(host: string): number {
    return this.delivered.get(host) ?? 0
  }

  /** Pinned when the trader sees the forecast held at its extreme, or enough has been delivered. */
  pinned(host: string): boolean {
    return this.trusted.has(host) || this.deliveredSinceSideChange(host) >= this.options.pinEvents
  }
}

/** Smallest level whose rate reaches `wanted`, within the flip window; null when none does. */
function levelFor(
  candidate: LaneCandidate,
  levels: readonly number[],
  wanted: number,
  maxRam: number,
  options: LaneOptions
): { ramGb: number; rate: LaneRate } | null {
  for (const ramGb of levels) {
    if (ramGb > maxRam) break
    const rate = candidate.rateAt(ramGb)
    if (!rate || rate.cycleSeconds > options.maxCycleSeconds) continue
    if (rate.eventsPerSecond >= wanted) return { ramGb, rate }
  }
  return null
}

/** Largest level that fits `maxRam` and the flip window. */
function largestLevel(
  candidate: LaneCandidate,
  levels: readonly number[],
  maxRam: number,
  options: LaneOptions
): { ramGb: number; rate: LaneRate } | null {
  let best: { ramGb: number; rate: LaneRate } | null = null
  for (const ramGb of levels) {
    if (ramGb > maxRam) break
    const rate = candidate.rateAt(ramGb)
    if (!rate || rate.cycleSeconds > options.maxCycleSeconds) continue
    if (!best || rate.eventsPerSecond > best.rate.eventsPerSecond) best = { ramGb, rate }
  }
  return best
}

/**
 * Split `totalRamGb` across the candidates (see the file comment). `netWorth` is the trader's;
 * without it every pin is worth its whole share cap.
 */
export function allocateLanes(
  candidates: readonly LaneCandidate[],
  totalRamGb: number,
  tracker: LaneTracker,
  options: LaneOptions = DEFAULT_LANE_OPTIONS,
  netWorth = Infinity
): LaneAllocation[] {
  const levels = laneLevels(totalRamGb, options.minLaneGb)
  if (levels.length === 0) return []
  let free = totalRamGb
  const lanes = new Map<string, LaneAllocation>()
  const worth = (candidate: LaneCandidate) =>
    candidate.volatility * Math.min(candidate.capacity, netWorth * options.netWorthCover)

  // 1. Holds, best value per GB first: cheap, and they protect pins that took hundreds of events.
  const pinned = candidates.filter((c) => tracker.pinned(c.host))
  const holdDensity = (candidate: LaneCandidate): number => {
    const sized = levelFor(candidate, levels, options.holdEventsPerSecond, totalRamGb, options)
    return sized ? worth(candidate) / sized.ramGb : 0
  }
  for (const candidate of [...pinned].sort((a, b) => holdDensity(b) - holdDensity(a))) {
    if (free < options.minLaneGb) break
    const sized = levelFor(candidate, levels, options.holdEventsPerSecond, free, options)
    if (!sized) continue
    lanes.set(candidate.host, { host: candidate.host, ramGb: sized.ramGb, rate: sized.rate, role: "hold" })
    free -= sized.ramGb
  }

  // 2. Pins. Finishing one sooner is worth its value for the time saved, so each next step of RAM
  //    goes where it buys the most value per remaining event: (value / events left) times the
  //    events per second it adds, per GB. With rates close to linear in RAM that pins the best
  //    company at full speed, then the next; a server that stops scaling hands the rest down.
  const remaining = (c: LaneCandidate) =>
    Math.max(options.pinEvents * 0.1, options.pinEvents - tracker.deliveredSinceSideChange(c.host))
  const pins = candidates
    .filter((c) => !tracker.pinned(c.host))
    .map((candidate) => ({ candidate, weight: worth(candidate) / remaining(candidate), level: -1, rate: 0 }))
    .filter((pin) => {
      const best = largestLevel(pin.candidate, levels, totalRamGb, options)
      return (
        pin.weight > 0 && best !== null && best.rate.eventsPerSecond * options.maxPinSeconds >= remaining(pin.candidate)
      )
    })
  const rateCache = new Map<string, LaneRate | null>()
  const rateOf = (candidate: LaneCandidate, level: number): LaneRate | null => {
    const key = candidate.host + "@" + level
    let rate = rateCache.get(key)
    if (rate === undefined) {
      rate = candidate.rateAt(levels[level])
      if (rate && rate.cycleSeconds > options.maxCycleSeconds) rate = null
      rateCache.set(key, rate)
    }
    return rate
  }
  for (;;) {
    let best: { pin: (typeof pins)[number]; level: number; rate: number; score: number } | null = null
    for (const pin of pins) {
      const ram = pin.level < 0 ? 0 : levels[pin.level]
      // Look a few levels up: small lanes on slow servers can deliver nothing at all.
      for (let level = pin.level + 1; level < Math.min(levels.length, pin.level + 1 + LOOK_AHEAD_LEVELS); level++) {
        const extra = levels[level] - ram
        if (extra > free) break
        const rate = rateOf(pin.candidate, level)?.eventsPerSecond ?? 0
        if (rate <= pin.rate) continue
        const score = (pin.weight * (rate - pin.rate)) / extra
        if (!best || score > best.score) best = { pin, level, rate, score }
      }
    }
    if (!best) break
    free -= levels[best.level] - (best.pin.level < 0 ? 0 : levels[best.pin.level])
    best.pin.level = best.level
    best.pin.rate = best.rate
  }
  for (const pin of pins) {
    if (pin.level < 0) continue
    const rate = rateOf(pin.candidate, pin.level)
    if (rate) lanes.set(pin.candidate.host, { host: pin.candidate.host, ramGb: levels[pin.level], rate, role: "pin" })
  }

  // 3. RAM no pin can use tightens the holds.
  for (const candidate of pinned) {
    const lane = lanes.get(candidate.host)
    if (!lane) continue
    const bigger = largestLevel(candidate, levels, lane.ramGb + free, options)
    if (bigger && bigger.ramGb > lane.ramGb && bigger.rate.eventsPerSecond > lane.rate.eventsPerSecond) {
      free -= bigger.ramGb - lane.ramGb
      lanes.set(candidate.host, { ...lane, ramGb: bigger.ramGb, rate: bigger.rate })
    }
    if (free < options.minLaneGb) break
  }
  return [...lanes.values()]
}

/** How many sqrt(2) steps (up to 8x RAM) the pin allocator looks past a lane's current size. */
const LOOK_AHEAD_LEVELS = 6
