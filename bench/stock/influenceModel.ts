/**
 * The hack side of stock influence, for the stock benchmark.
 *
 * The trader bench runs the market one 6 s update at a time; this adds the batcher next to it. What
 * a farm can deliver comes from the shipped batch analysis (`analyzeServerThresholds`, the search
 * batch.ts picks its hack threshold with) run on the batch bench's fake NS, and which server gets
 * each cycle comes from the shipped scheduler (libraries/stock/influenceSchedule.ts). The model
 * only supplies time: a cycle is planned with the sides the trader last published, every worker's
 * flag is fixed at launch, and the events land over the last part of the cycle, when the batches do.
 *
 * Not modelled: the hack level rising from the batches' own XP (a run keeps the level it starts
 * with, which understates a long run), and RAM the trader and batcher scripts themselves use.
 */

import type { NS, Player } from "@ns"
import { calculateBatchTimings } from "@/libraries/batchExecution.js"
import { DEFAULT_BATCH_OPTIONS } from "@/libraries/batchOptions.js"
import { analyzeServerThresholds } from "@/libraries/thresholdSearch.js"
import type { StockInfluencePlan } from "@/libraries/stock/influence.js"
import {
  InfluenceScheduler,
  influenceCandidates,
  type AnalysedServer,
  type InfluenceScheduleOptions,
  type InfluenceSide,
} from "@/libraries/stock/influenceSchedule.js"
import type { StockMarketSim } from "@/libraries/stock/marketModel.js"
import {
  DEFAULT_LANE_OPTIONS,
  LaneTracker,
  allocateLanes,
  laneLevels,
  type LaneCandidate,
  type LaneOptions,
} from "@/libraries/stock/influenceLanes.js"
import { STOCK_SERVERS } from "@/libraries/stock/stockServers.js"

import {
  BatchSim,
  DEFAULT_WORLD,
  calculateHackingChance,
  createBatchNs,
  createForeignServer,
  runScenario as runBatchScenario,
  serverCopy,
  type ForeignServerSpec,
} from "../batch/batchSimCore"

/** Seconds per stock update without bonus time. */
export const STOCK_UPDATE_SECONDS = 6

/**
 * Company servers: `[start security, base money, required hacking, growth]`, the midpoints of the
 * ranges in bitburner-src Server/data/servers.ts (max money is 25x the base, min security a third
 * of the start). The game draws each value once per BitNode, so a real server differs a little.
 */
const COMPANY_SERVERS: Record<string, readonly [number, number, number, number]> = {
  foodnstuff: [10, 2e6, 1, 5],
  "sigma-cosmetics": [10, 2.3e6, 5, 10],
  joesguns: [15, 2.5e6, 10, 20],
  "omega-net": [30, 65e6, 200, 35],
  computek: [60, 235e6, 350, 55],
  netlink: [70, 275e6, 400, 60],
  catalyst: [65, 425e6, 425, 40],
  "rho-construction": [50, 600e6, 500, 50],
  "alpha-ent": [60, 675e6, 550, 55],
  syscore: [70, 500e6, 600, 65],
  "lexo-corp": [70, 750e6, 700, 60],
  "global-pharm": [80, 1.625e9, 800, 85],
  "nova-med": [70, 1.175e9, 812, 75],
  solaris: [75, 800e6, 800, 75],
  microdyne: [70, 600e6, 838, 80],
  "titan-labs": [75, 825e6, 838, 70],
  vitalife: [85, 750e6, 838, 70],
  helios: [90, 650e6, 850, 75],
  "univ-energy": [85, 1.15e9, 850, 85],
  icarus: [90, 950e6, 888, 90],
  aerocorp: [85, 1.1e9, 888, 60],
  omnia: [90, 950e6, 900, 65],
  defcomm: [90, 875e6, 950, 60],
  stormtech: [85, 1.1e9, 975, 80],
  omnitek: [95, 17.5e9, 1000, 97],
  blade: [93, 25e9, 1050, 70],
  "4sigma": [65, 20e9, 1075, 87],
  clarkinc: [55, 20e9, 1100, 60],
  fulcrumtech: [90, 1.6e9, 1100, 90],
  "kuai-gong": [97, 25e9, 1125, 95],
  megacorp: [99, 50e9, 1225, 99],
  ecorp: [99, 50e9, 1225, 99],
  fulcrumassets: [99, 1e6, 1350, 1],
}

export const STOCK_SERVER_SPECS: Record<string, ForeignServerSpec> = Object.fromEntries(
  Object.entries(COMPANY_SERVERS).map(([hostname, [hackDifficulty, baseMoney, requiredHackingSkill, serverGrowth]]) => [
    hostname,
    { hostname, hackDifficulty, baseMoney, requiredHackingSkill, serverGrowth },
  ])
)

/** The farm and player the batcher has. */
export interface HackSideSetup {
  /** RAM the batcher can fill, in GB, on one host (home, in BitNode 8). 0 turns the hack side off. */
  ramGb: number
  /** Hacking level, constant for the run. */
  hackLevel: number
  /** Cores of that host: they scale grow and weaken. */
  cores?: number
  /**
   * The BitNode's `ScriptHackMoney`: the share of a hack's normal take that leaves the server. 0.3 in
   * BitNode 8, where it is the reason influence is three times as expensive as elsewhere.
   */
  hackMoneyMult?: number
  /** Seconds between the end of one cycle and the launch of the next (target analysis, planning). */
  overheadSeconds?: number
  /** Scheduler overrides, for experiments. */
  schedule?: Partial<InfluenceScheduleOptions>
  /** Override of the scheduler's limit on how slow a server may be, for experiments. */
  maxWeakenMs?: number
  /**
   * "concurrent" (default): the farm is split across company servers batched side by side
   * (libraries/stock/influenceLanes.ts). "sequential": the whole farm on one server per cycle
   * (influenceSchedule.ts), what batch.ts did first.
   */
  mode?: "concurrent" | "sequential"
  /** Lane allocator overrides, for experiments. */
  lanes?: Partial<LaneOptions>
}

/** What one batch cycle on a company server delivers with the whole farm. */
export interface HostCapacity extends AnalysedServer {
  symbol: string
  hackChance: number
  batches: number
  /** Share of max money each batch steals. */
  stealShare: number
  cycleSeconds: number
  /** The last part of the cycle, during which the batches land. */
  landSeconds: number
  /** Expected stock-flagged events per cycle: batches x share x hack chance. */
  eventsPerCycle: number
  eventsPerSecond: number
  /** Rough time to bring an untouched server to max money and min security. */
  prepSeconds: number
  /** RAM one cycle holds, in GB: batches x batch RAM. Usually far below the farm at this rate. */
  ramUsedGb: number
}

const HOST_SYMBOL: Record<string, string> = {}
for (const [symbol, hosts] of Object.entries(STOCK_SERVERS)) for (const host of hosts) HOST_SYMBOL[host] = symbol

const capacityCache = new Map<string, HostCapacity[]>()

/**
 * Every company server the player can hack, with what a cycle delivers, best rate first. Runs the
 * shipped threshold search once per server, so it is cached per setup.
 */
export function hackSideCapacity(setup: HackSideSetup): HostCapacity[] {
  const cores = Math.max(1, Math.floor(setup.cores ?? 1))
  const hackMoneyMult = setup.hackMoneyMult ?? 1
  const key = `${setup.ramGb}|${setup.hackLevel}|${cores}|${hackMoneyMult}`
  const cached = capacityCache.get(key)
  if (cached) return cached

  const options = DEFAULT_BATCH_OPTIONS
  const sim = new BatchSim(setup.hackLevel, 1)
  sim.player.mults.hacking_money = hackMoneyMult
  // `ramGb` is what the batcher may use, so the reserve the scripts keep free on home is added back.
  sim.addNode({ hostname: "home", ram: setup.ramGb + options.homeReserveGb, cores })
  const ns = createBatchNs(sim) as unknown as NS
  const player = sim.player as unknown as Player

  const hosts: HostCapacity[] = []
  for (const [hostname, spec] of Object.entries(STOCK_SERVER_SPECS)) {
    const symbol = HOST_SYMBOL[hostname]
    if (!symbol || spec.requiredHackingSkill > setup.hackLevel || !(setup.ramGb > 0)) continue
    const target = createForeignServer(spec)
    target.moneyAvailable = target.moneyMax
    target.hackDifficulty = target.minDifficulty
    sim.addServer(target)
    const server = serverCopy(target)

    const analysis = analyzeServerThresholds(ns, server, {
      totalMaxRam: setup.ramGb,
      nodeRamLimit: setup.ramGb,
      myCores: cores,
      batchDelay: options.batchDelay,
      nodes: ["home"],
      prepTime: 0,
      batchCycles: 10,
      player,
      hackScriptRam: sim.scriptRam.hack,
      weakenScriptRam: sim.scriptRam.weaken,
      growScriptRam: sim.scriptRam.grow,
      options,
    })
    const row = analysis.rows.find((candidate) => candidate.threshold === analysis.optimalThreshold)
    if (!row || !(row.batches > 0) || !(row.moneyPerCycle > 0)) continue

    const timings = calculateBatchTimings(ns, server, player, options.batchDelay, options.batchStrategy)
    const hackChance = calculateHackingChance(target, sim.player)
    const cycleSeconds = row.cycleTime / 1000
    const eventsPerCycle = (row.moneyPerCycle * hackChance) / target.moneyMax
    hosts.push({
      serverName: hostname,
      symbol,
      moneyMax: target.moneyMax,
      weakenTime: timings.weakenTime,
      optimalThreshold: analysis.optimalThreshold,
      moneyPerSecondPrepped: analysis.bestMoneyPerSecondPrepped,
      cycleTime: row.cycleTime,
      hackChance,
      batches: row.batches,
      ramUsedGb: row.batches * row.batchRam,
      stealShare: row.moneyPerBatch / target.moneyMax,
      cycleSeconds,
      landSeconds: Math.max(0, (row.cycleTime - timings.weakenTime) / 1000),
      eventsPerCycle,
      eventsPerSecond: eventsPerCycle / cycleSeconds,
      // An untouched server starts at 4% money and three times its minimum security: a few rounds of
      // weaken and grow, each one weaken long and slower than at the floor.
      prepSeconds: (4 * timings.weakenTime) / 1000,
    })
  }
  hosts.sort((a, b) => b.eventsPerSecond - a.eventsPerSecond)
  capacityCache.set(key, hosts)
  return hosts
}

/** One real batch cycle on a company server, next to what the capacity model said it would deliver. */
export interface HackSideCheck {
  host: string
  predictedEvents: number
  /** Sum of (money stolen / max money) over the cycle's hacks: the nudges when pushing down. */
  hackEvents: number
  /** The same for the grows that restore it: the nudges when pushing up. */
  growEvents: number
  predictedCycleSeconds: number
  actualCycleSeconds: number
  batches: number
  completeBatches: number
  hacksLanded: number
}

/**
 * Run the shipped batch pipeline (threshold search, thread math, packing, execution) for one cycle
 * on the batch simulator, with the same farm and player the capacity model assumes, and count what
 * the landed hacks and grows actually moved. This is the check that the stock bench's event rates
 * are what batch.ts would deliver, not just what the analysis predicts.
 */
export async function checkHackSideCycle(setup: HackSideSetup, host: string, seed = 20260101): Promise<HackSideCheck> {
  const predicted = hackSideCapacity(setup).find((entry) => entry.serverName === host)
  const serverSpec = STOCK_SERVER_SPECS[host]
  if (!predicted || !serverSpec) throw new Error(`'${host}' is not a company server this setup can hack`)
  const options = DEFAULT_BATCH_OPTIONS
  const result = await runBatchScenario(
    { target: host, playerHackLevel: setup.hackLevel, serverSpec },
    {
      ...DEFAULT_WORLD,
      nodes: [{ hostname: "home", ram: setup.ramGb + options.homeReserveGb, cores: Math.max(1, setup.cores ?? 1) }],
      options,
      seed,
    },
    undefined,
    { onWorld: ({ sim }) => void (sim.player.mults.hacking_money = setup.hackMoneyMult ?? 1) }
  )
  return {
    host,
    predictedEvents: predicted.eventsPerCycle,
    hackEvents: result.stats.hackShare,
    growEvents: result.stats.growShare,
    predictedCycleSeconds: predicted.cycleSeconds,
    actualCycleSeconds: result.actualCycleTime / 1000,
    batches: result.batches,
    completeBatches: result.completeBatches,
    hacksLanded: result.stats.hackSuccesses,
  }
}

function poisson(rng: () => number, mean: number): number {
  if (!(mean > 0)) return 0
  if (mean > 30) {
    const u = Math.max(1e-12, rng())
    const v = rng()
    return Math.max(0, Math.round(mean + Math.sqrt(mean) * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)))
  }
  const limit = Math.exp(-mean)
  let count = 0
  let product = 1
  do {
    count++
    product *= rng()
  } while (product > limit)
  return count - 1
}

interface RunningCycle {
  host: HostCapacity
  /** The side the trader wanted when the workers launched; they keep it until they land. */
  side: InfluenceSide
  landStart: number
  end: number
}

export interface HackSideStats {
  cycles: number
  /** Events that landed, per stock symbol. */
  events: Record<string, number>
  /** Events that pushed against the side the trader wanted by the time they landed. */
  staleEvents: number
}

/**
 * The batcher running next to the trader. Call `step` once per stock update, after the trader has
 * decided and published; it plays the 6 s until the next update.
 */
export class HackSideModel implements HackSide {
  readonly capacity: HostCapacity[]
  readonly stats: HackSideStats = { cycles: 0, events: {}, staleEvents: 0 }
  private readonly scheduler: InfluenceScheduler
  private readonly byHost = new Map<string, HostCapacity>()
  private readonly prepped = new Set<string>()
  private readonly overheadSeconds: number
  private readonly maxWeakenMs: number | undefined
  private now = 0
  private cycle: RunningCycle | null = null

  constructor(
    setup: HackSideSetup,
    private readonly rng: () => number
  ) {
    this.capacity = hackSideCapacity(setup)
    for (const host of this.capacity) this.byHost.set(host.serverName, host)
    this.scheduler = new InfluenceScheduler(setup.schedule)
    this.overheadSeconds = Math.max(0, setup.overheadSeconds ?? 2)
    this.maxWeakenMs = setup.maxWeakenMs
  }

  step(plan: StockInfluencePlan | null, market: StockMarketSim): void {
    const until = this.now + STOCK_UPDATE_SECONDS
    let time = this.now
    while (time < until) {
      if (!this.cycle) {
        this.cycle = this.launch(plan, time)
        // Nothing worth batching right now: look again at the next update.
        if (!this.cycle) break
      }
      const cycle = this.cycle
      const segmentEnd = Math.min(until, cycle.end)
      const landed = this.landedShare(cycle, time, segmentEnd)
      if (landed > 0) {
        const events = poisson(this.rng, cycle.host.eventsPerCycle * landed)
        if (events > 0) {
          const stock = market.getStock(cycle.host.symbol)
          stock.changeForecastForecast(stock.otlkMagForecast + (cycle.side === "long" ? 0.1 : -0.1) * events)
          this.stats.events[cycle.host.symbol] = (this.stats.events[cycle.host.symbol] ?? 0) + events
          const wanted = plan?.sides[cycle.host.serverName]
          if (wanted && wanted !== cycle.side) this.stats.staleEvents += events
        }
      }
      time = segmentEnd
      if (time >= cycle.end) {
        this.scheduler.recordCycle(cycle.host.serverName, cycle.host.eventsPerCycle, time)
        this.stats.cycles++
        this.cycle = null
      }
    }
    this.now = until
  }

  /** Share of a cycle's events that land between two times. */
  private landedShare(cycle: RunningCycle, from: number, to: number): number {
    const window = cycle.end - cycle.landStart
    if (!(window > 0)) return to >= cycle.end ? 1 : 0
    return Math.max(0, Math.min(to, cycle.end) - Math.max(from, cycle.landStart)) / window
  }

  private launch(plan: StockInfluencePlan | null, time: number): RunningCycle | null {
    if (!plan) return null
    // The model's clock starts at the first publish, and the trader publishes right after an update.
    const flipAt = plan.updatesToFlip !== undefined ? this.now + plan.updatesToFlip * STOCK_UPDATE_SECONDS : undefined
    const request = {
      sides: plan.sides,
      pinned: new Set(plan.pinned),
      flipAt,
      volatility: plan.volatility,
      capacity: plan.capacity,
      netWorth: plan.netWorth,
    }
    const candidates = influenceCandidates(
      request,
      this.capacity,
      (host) => this.byHost.get(host)?.hackChance ?? 0,
      this.maxWeakenMs
    )
    const pick = this.scheduler.pick(candidates, time, request)
    const host = pick ? this.byHost.get(pick.host) : undefined
    if (!pick || !host) return null
    let start = time + this.overheadSeconds
    if (!this.prepped.has(host.serverName)) {
      this.prepped.add(host.serverName)
      start += host.prepSeconds
    }
    const end = start + host.cycleSeconds
    return { host, side: pick.side, landStart: end - host.landSeconds, end }
  }
}

interface Lane {
  host: HostCapacity
  ramGb: number
  side: InfluenceSide
  landStart: number
  end: number
}

/** The interface the bench drives, whichever way the farm is scheduled. */
export interface HackSide {
  readonly stats: HackSideStats
  step(plan: StockInfluencePlan | null, market: StockMarketSim): void
}

/**
 * The farm split into lanes, one company server each, all batching at once (influenceLanes.ts).
 * Each lane's rate is the shipped threshold search's at that lane's RAM; the allocation is redone
 * every update from the trader's latest plan, and a lane that finishes relaunches at its new size.
 */
export class ConcurrentHackSideModel implements HackSide {
  readonly stats: HackSideStats = { cycles: 0, events: {}, staleEvents: 0 }
  private readonly options: LaneOptions
  private readonly tracker: LaneTracker
  private readonly levels: number[]
  private readonly atLevel = new Map<number, Map<string, HostCapacity>>()
  private readonly lanes = new Map<string, Lane>()
  private readonly prepped = new Set<string>()
  private readonly overheadSeconds: number
  private now = 0

  constructor(
    private readonly setup: HackSideSetup,
    private readonly rng: () => number
  ) {
    this.options = { ...DEFAULT_LANE_OPTIONS, ...setup.lanes }
    this.tracker = new LaneTracker(this.options)
    this.levels = laneLevels(setup.ramGb, this.options.minLaneGb)
    this.overheadSeconds = Math.max(0, setup.overheadSeconds ?? 1)
  }

  /** What every company server delivers with a lane of exactly `ramGb` (a level). */
  private capacityAt(ramGb: number): Map<string, HostCapacity> {
    let byHost = this.atLevel.get(ramGb)
    if (!byHost) {
      byHost = new Map(hackSideCapacity({ ...this.setup, ramGb }).map((host) => [host.serverName, host]))
      this.atLevel.set(ramGb, byHost)
    }
    return byHost
  }

  /** Every company server the plan names that this player can hack, as an allocator candidate. */
  private candidates(plan: StockInfluencePlan): LaneCandidate[] {
    const full = this.capacityAt(this.levels[this.levels.length - 1] ?? this.setup.ramGb)
    const out: LaneCandidate[] = []
    for (const [host, side] of Object.entries(plan.sides)) {
      const capacity = full.get(host)
      if (!capacity) continue
      out.push({
        host,
        symbol: capacity.symbol,
        side,
        volatility: plan.volatility[host] ?? 0.01,
        capacity: plan.capacity[host] ?? Infinity,
        rateAt: (ramGb) => {
          const at = this.capacityAt(ramGb).get(host)
          return at
            ? { eventsPerSecond: at.eventsPerSecond, cycleSeconds: at.cycleSeconds, hackThreshold: at.optimalThreshold }
            : null
        },
      })
    }
    return out
  }

  /** The lanes running now, for diagnostics. */
  running(): { host: string; ramGb: number; side: InfluenceSide; pinned: boolean }[] {
    return [...this.lanes.values()].map((lane) => ({
      host: lane.host.serverName,
      ramGb: lane.ramGb,
      side: lane.side,
      pinned: this.tracker.pinned(lane.host.serverName),
    }))
  }

  step(plan: StockInfluencePlan | null, market: StockMarketSim): void {
    const until = this.now + STOCK_UPDATE_SECONDS
    const flipAt = plan?.updatesToFlip !== undefined ? this.now + plan.updatesToFlip * STOCK_UPDATE_SECONDS : undefined
    let allocation = new Map<string, number>()
    if (plan) {
      this.tracker.observe({
        sides: plan.sides,
        pinned: new Set(plan.pinned),
        flipAt,
        volatility: plan.volatility,
        capacity: plan.capacity,
        netWorth: plan.netWorth,
      })
      // Close to a possible flip only cycles that land before it are worth starting, so the RAM
      // of the slow lanes goes to fast ones until then.
      const flipIn = flipAt !== undefined ? flipAt - this.now : Infinity
      const maxCycleSeconds = Math.min(
        this.options.maxCycleSeconds,
        flipIn >= 0 ? (flipIn - 3 - this.overheadSeconds) / 1.05 : Infinity
      )
      const lanes = allocateLanes(
        this.candidates(plan),
        this.setup.ramGb,
        this.tracker,
        maxCycleSeconds > 0 ? { ...this.options, maxCycleSeconds } : this.options,
        plan.netWorth
      )
      allocation = new Map(lanes.map((lane) => [lane.host, lane.ramGb]))
    }
    const hosts = new Set([...allocation.keys(), ...this.lanes.keys()])
    for (const host of hosts) {
      let time = this.now
      while (time < until) {
        let lane = this.lanes.get(host)
        if (!lane) {
          const ramGb = allocation.get(host)
          if (!ramGb || !plan) break
          lane = this.launch(host, ramGb, plan, time, flipAt) ?? undefined
          if (!lane) break
          this.lanes.set(host, lane)
        }
        const segmentEnd = Math.min(until, lane.end)
        const window = lane.end - lane.landStart
        const landed =
          window > 0
            ? Math.max(0, Math.min(segmentEnd, lane.end) - Math.max(time, lane.landStart)) / window
            : segmentEnd >= lane.end
              ? 1
              : 0
        if (landed > 0) {
          const events = poisson(this.rng, lane.host.eventsPerCycle * landed)
          if (events > 0) {
            const stock = market.getStock(lane.host.symbol)
            stock.changeForecastForecast(stock.otlkMagForecast + (lane.side === "long" ? 0.1 : -0.1) * events)
            this.stats.events[lane.host.symbol] = (this.stats.events[lane.host.symbol] ?? 0) + events
            if (plan && plan.sides[host] !== lane.side) this.stats.staleEvents += events
            if (plan && plan.sides[host] === lane.side) this.tracker.record(host, events)
          }
        }
        time = segmentEnd
        if (time >= lane.end) {
          this.stats.cycles++
          this.lanes.delete(host)
        }
      }
    }
    this.now = until
  }

  private launch(
    host: string,
    ramGb: number,
    plan: StockInfluencePlan,
    time: number,
    flipAt: number | undefined
  ): Lane | null {
    let used = 0
    for (const lane of this.lanes.values()) used += lane.ramGb
    // A lane only starts with the RAM that is free now; the allocation may have moved under the
    // lanes still running.
    let size = ramGb
    if (used + size > this.setup.ramGb) {
      size = 0
      for (const level of this.levels) if (level <= this.setup.ramGb - used) size = level
    }
    const capacity = size > 0 ? this.capacityAt(size).get(host) : undefined
    if (!capacity) return null
    let start = time + this.overheadSeconds
    if (!this.prepped.has(host)) {
      this.prepped.add(host)
      start += capacity.prepSeconds
    }
    const end = start + capacity.cycleSeconds
    // Same guard as the batcher: a cycle that would land after the next possible flip waits.
    if (flipAt !== undefined && flipAt > time && end + 3 + 0.05 * capacity.cycleSeconds > flipAt) return null
    return { host: capacity, ramGb: size, side: plan.sides[host], landStart: end - capacity.landSeconds, end }
  }
}

/** The hack side the setup asks for. */
export function createHackSide(setup: HackSideSetup, rng: () => number): HackSide {
  return setup.mode === "sequential" ? new HackSideModel(setup, rng) : new ConcurrentHackSideModel(setup, rng)
}
