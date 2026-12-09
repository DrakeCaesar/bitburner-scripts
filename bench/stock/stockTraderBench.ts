/**
 * Stock trader benchmark CLI: runs the real strategy (src/libraries/stock/trader.ts) against
 * the local Bitburner market model (bench/stock/stockMarketModel.ts).
 *
 * Bundle + run:
 *   pnpm run test:stock
 *   pnpm run test:stock -- --capital 10b --ticks 3000 --seeds 5
 *   pnpm run test:stock -- --rotation 4 --compare --seed-range 1-100 (a config vs the shipped defaults)
 *   pnpm run test:stock -- --grid entry-edge=0.002,0.003 --grid max-positions=3,8
 *   pnpm run test:stock -- --selftest
 *
 * GUI: pnpm run stock:viz  ->  open bench/stock/stockTraderViz.html
 */

import { pathToFileURL } from "node:url"

import {
  NO_4S_ONLY_KEYS,
  mergeStockTraderConfigs,
  type StockDataMode,
  type StockTraderConfig,
  type StockTraderConfigs,
  type StockTraderConfigsInput,
} from "@/libraries/stock/config.js"
import { buildConfigSummary } from "@/libraries/stock/trader.js"

import { MS_PER_STOCK_UPDATE, STOCK_MARKET_COMMISSION, StockMarketSim, createNsStub } from "./stockMarketModel.js"
import {
  DEFAULT_CAPITAL,
  DEFAULT_SEED,
  DEFAULT_TICKS,
  SEED_STRIDE,
  StockTuner,
  aggregate,
  genomeKey,
  logGrowth,
  EARLY_GROWTH_TARGET,
  measureHeadroom,
  pairResults,
  pairedGain,
  randomSeeds,
  runHoldBaseline,
  runSelfTest,
  runTraderScenario,
  scoreGenome,
  stockGeneSpecs,
  type Aggregate,
  type BenchResult,
  type GenomeScore,
  type PairedGain,
  type PairedStats,
  type StockGeneSpec,
  type StockGenome,
  type TuneGeneration,
} from "./stockBenchCore.js"
import { checkHackSideCycle, hackSideCapacity, type HackSideSetup } from "./influenceModel.js"

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

type ConfigKey = keyof StockTraderConfig

interface ConfigFlagSpec {
  key: ConfigKey
  kind: "number" | "boolean"
}

const CONFIG_FLAGS: Record<string, ConfigFlagSpec> = {
  "money-keep": { key: "moneyKeep", kind: "number" },
  reserve: { key: "reserveFraction", kind: "number" },
  "entry-edge": { key: "entryEdge", kind: "number" },
  "exit-edge": { key: "exitEdge", kind: "number" },
  "history-ticks": { key: "historyTicks", kind: "number" },
  "max-positions": { key: "maxOpenPositions", kind: "number" },
  "max-weight": { key: "maxWeight", kind: "number" },
  "max-share-fraction": { key: "maxShareFraction", kind: "number" },
  "min-new-weight": { key: "minNewWeight", kind: "number" },
  slices: { key: "slices", kind: "number" },
  rotation: { key: "rotationCostFactor", kind: "number" },
  impact: { key: "impactScale", kind: "number" },
  "idle-fraction": { key: "idleEntryFraction", kind: "number" },
  variance: { key: "varianceScale", kind: "number" },
  "stop-loss": { key: "stopLossPct", kind: "number" },
  "relever-short": { key: "releverShortAt", kind: "number" },
  "min-shares": { key: "minShares", kind: "number" },
  shorts: { key: "enableShorts", kind: "boolean" },
  "buy-4s-at": { key: "buy4sAtNetWorth", kind: "number" },
}

/** Both sets, each written to only by the flags that address it. */
interface CliConfigs {
  with4S: Partial<StockTraderConfig>
  no4S: Partial<StockTraderConfig>
}

const MODES: readonly StockDataMode[] = ["with4S", "no4S"]
const NO_4S_ONLY = new Set<string>(NO_4S_ONLY_KEYS)

/**
 * A config flag and the set(s) it writes: `--entry-edge` sets both, `--4s-entry-edge` only the
 * with-4S set, `--no4s-entry-edge` only the no-4S set. `--no4s-rotation` keeps its old meaning that
 * way. The no-4S-only fields (history, buy-4s-at) always go to the no-4S set.
 */
function resolveConfigFlag(flag: string): { spec: ConfigFlagSpec; modes: readonly StockDataMode[] } | null {
  let name = flag
  let modes: readonly StockDataMode[] = MODES
  if (name.startsWith("no4s-")) {
    name = name.slice(5)
    modes = ["no4S"]
  } else if (name.startsWith("4s-")) {
    name = name.slice(3)
    modes = ["with4S"]
  }
  const spec = CONFIG_FLAGS[name]
  if (!spec) return null
  if (NO_4S_ONLY.has(spec.key)) {
    if (modes.length === 1 && modes[0] === "with4S") return null
    modes = ["no4S"]
  }
  return { spec, modes }
}

interface CliOptions {
  capital: number
  ticks: number
  seed: number
  seeds: number
  /** When set, seeds are exactly from..to inclusive instead of `seed + i * SEED_STRIDE`. */
  seedRange: { from: number; to: number } | null
  /** Draw the seeds from a deterministic pseudo-random stream instead of a fixed stride. */
  seedStream: number | null
  bitNode: number
  ownedSf8: number
  config: CliConfigs
  /** Also run the shipped defaults on the same seeds and print the paired difference. */
  compare: boolean
  marketData: boolean
  /** Modelled stock-flagged hack/grow events per update on each held company's server. */
  influence: number
  /** RAM in GB of the modelled batcher (influenceModel.ts); 0 = no batcher. */
  hackRamGb: number
  hackLevel: number
  hackCores: number
  /** The BitNode's ScriptHackMoney; null = 0.3 in BitNode 8, 1 elsewhere. */
  hackMoneyMult: number | null
  /** How the modelled batcher uses its RAM (--hack-schedule). */
  hackSchedule: "concurrent" | "sequential"
  /** Print what the batcher can deliver per company server, checked against the batch simulator. */
  hackCapacity: boolean
  baseline: "none" | "filtered" | "all"
  grid: { flag: string; key: ConfigKey; modes: readonly StockDataMode[]; values: number[] }[]
  json: boolean
  quiet: boolean
  symbols: number
  selfTest: boolean
  help: boolean
  tune: boolean
  generations: number
  population: number
  tuneSeed: number
  /** Print the ideal-frictionless ceiling next to the run and say how much of it the run captured. */
  headroom: boolean
}

const SUFFIX_MULTIPLIERS: Record<string, number> = {
  k: 1e3,
  m: 1e6,
  b: 1e9,
  t: 1e12,
  q: 1e15,
}

export function parseNumberArg(text: string): number {
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)([kmbtq])?$/i.exec(text.trim())
  if (!match) return NaN
  const value = Number(match[1])
  const suffix = match[2]?.toLowerCase()
  return suffix ? value * SUFFIX_MULTIPLIERS[suffix] : value
}

function requireNumber(flag: string, text: string | undefined): number {
  const value = text === undefined ? NaN : parseNumberArg(text)
  if (!Number.isFinite(value)) throw new Error(`--${flag} expects a number, got '${text ?? ""}'`)
  return value
}

/** RAM in GB: a bare number is GB, and `512gb`, `16tb`, `1pb` are what they say. */
function parseRamArg(flag: string, text: string | undefined): number {
  const match = /^(\d+\.?\d*)\s*(gb|tb|pb)?$/i.exec((text ?? "").trim())
  if (!match) throw new Error(`--${flag} expects a size like 4096, 16tb or 1pb, got '${text ?? ""}'`)
  const unit = (match[2] ?? "gb").toLowerCase()
  return Number(match[1]) * (unit === "pb" ? 1024 * 1024 : unit === "tb" ? 1024 : 1)
}

function ramLabel(gb: number): string {
  if (gb >= 1024 * 1024) return `${Number((gb / 1024 / 1024).toFixed(2))}PB`
  if (gb >= 1024) return `${Number((gb / 1024).toFixed(2))}TB`
  return `${gb}GB`
}

/** The modelled batcher these options describe, or undefined when there is none. */
function hackSideOf(options: CliOptions): HackSideSetup | undefined {
  if (!(options.hackRamGb > 0)) return undefined
  return {
    ramGb: options.hackRamGb,
    hackLevel: options.hackLevel,
    cores: options.hackCores,
    hackMoneyMult: options.hackMoneyMult ?? (options.bitNode === 8 ? 0.3 : 1),
    mode: options.hackSchedule,
  }
}

function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    capital: DEFAULT_CAPITAL,
    ticks: DEFAULT_TICKS,
    seed: DEFAULT_SEED,
    seeds: 1,
    seedRange: null,
    seedStream: null,
    bitNode: 8,
    ownedSf8: 3,
    config: { with4S: {}, no4S: {} },
    compare: false,
    marketData: true,
    influence: 0,
    hackRamGb: 0,
    hackLevel: 500,
    hackCores: 1,
    hackMoneyMult: null,
    hackSchedule: "concurrent",
    hackCapacity: false,
    baseline: "filtered",
    grid: [],
    json: false,
    quiet: false,
    symbols: 10,
    selfTest: false,
    help: false,
    tune: false,
    generations: 6,
    population: 6,
    tuneSeed: 1,
    headroom: false,
  }

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]
    // pnpm 10 forwards a bare `--` separator through `pnpm run`; ignore it.
    if (raw === "--") continue
    if (!raw.startsWith("--")) throw new Error(`Unexpected argument '${raw}'`)
    const eq = raw.indexOf("=")
    const flag = (eq === -1 ? raw.slice(2) : raw.slice(2, eq)).toLowerCase()
    const nextValue = (): string => {
      if (eq !== -1) return raw.slice(eq + 1)
      const value = argv[++i]
      if (value === undefined) throw new Error(`--${flag} expects a value`)
      return value
    }

    switch (flag) {
      case "capital":
        options.capital = requireNumber(flag, nextValue())
        break
      case "ticks": {
        const text = nextValue()
        const ticks = Math.floor(requireNumber(flag, text))
        if (!(ticks >= 1)) throw new Error(`--ticks expects at least 1 update, got '${text}'`)
        options.ticks = ticks
        break
      }
      case "seed":
        options.seed = Math.floor(requireNumber(flag, nextValue()))
        break
      case "seeds":
        options.seeds = Math.max(1, Math.floor(requireNumber(flag, nextValue())))
        break
      case "seed-stream":
        options.seedStream = Math.max(1, Math.floor(requireNumber(flag, nextValue())))
        break
      case "seed-range": {
        const text = nextValue()
        const match = /^(\d+)\s*[-:.]\s*(\d+)$/.exec(text.trim())
        if (!match) throw new Error(`--seed-range expects <first>-<last>, got '${text}'`)
        const from = Number(match[1])
        const to = Number(match[2])
        if (to < from) throw new Error(`--seed-range ${from}-${to}: last seed is below the first`)
        options.seedRange = { from, to }
        options.seeds = to - from + 1
        break
      }
      case "node":
        options.bitNode = Math.floor(requireNumber(flag, nextValue()))
        break
      case "sf8":
        options.ownedSf8 = Math.floor(requireNumber(flag, nextValue()))
        break
      case "baseline": {
        const value = nextValue().toLowerCase()
        if (value !== "none" && value !== "filtered" && value !== "all") {
          throw new Error(`--baseline expects none|filtered|all, got '${value}'`)
        }
        options.baseline = value
        break
      }
      case "symbols":
        options.symbols = Math.max(0, Math.floor(requireNumber(flag, nextValue())))
        break
      case "compare":
        options.compare = true
        break
      case "no-4s":
        options.marketData = false
        break
      case "influence":
        options.influence = Math.max(0, requireNumber(flag, nextValue()))
        break
      case "hack-ram":
        options.hackRamGb = parseRamArg(flag, nextValue())
        break
      case "hack-level":
        options.hackLevel = Math.max(1, Math.floor(requireNumber(flag, nextValue())))
        break
      case "hack-cores":
        options.hackCores = Math.max(1, Math.floor(requireNumber(flag, nextValue())))
        break
      case "hack-money-mult":
        options.hackMoneyMult = Math.max(0, requireNumber(flag, nextValue()))
        break
      case "hack-capacity":
        options.hackCapacity = true
        break
      case "hack-schedule": {
        const value = nextValue()
        if (value === "lanes" || value === "concurrent") options.hackSchedule = "concurrent"
        else if (value === "sequential" || value === "one") options.hackSchedule = "sequential"
        else throw new Error(`--hack-schedule takes lanes or sequential, not '${value}'`)
        break
      }
      case "tune":
        options.tune = true
        break
      case "generations":
        options.generations = Math.max(1, Math.floor(requireNumber(flag, nextValue())))
        break
      case "population":
        options.population = Math.max(2, Math.floor(requireNumber(flag, nextValue())))
        break
      case "tune-seed":
        options.tuneSeed = Math.max(1, Math.floor(requireNumber(flag, nextValue())))
        break
      case "grid": {
        const spec = nextValue()
        const eqIdx = spec.indexOf("=")
        if (eqIdx === -1) throw new Error(`--grid expects <flag>=<v1,v2,...>, got '${spec}'`)
        const gridFlag = spec.slice(0, eqIdx).toLowerCase()
        const resolved = resolveConfigFlag(gridFlag)
        const configFlag = resolved?.spec
        if (!resolved || !configFlag || configFlag.kind !== "number") {
          throw new Error(`--grid does not support '${gridFlag}' (numeric config flags only)`)
        }
        const values = spec
          .slice(eqIdx + 1)
          .split(",")
          .filter((part) => part.trim() !== "")
          .map((part) => requireNumber(gridFlag, part))
        if (values.length === 0) throw new Error(`--grid ${gridFlag} needs at least one value`)
        options.grid.push({ flag: gridFlag, key: configFlag.key, modes: resolved.modes, values })
        break
      }
      case "headroom":
        options.headroom = true
        break
      case "json":
        options.json = true
        break
      case "quiet":
        options.quiet = true
        break
      case "selftest":
        options.selfTest = true
        break
      case "help":
        options.help = true
        break
      default: {
        const resolved = resolveConfigFlag(flag)
        if (!resolved) throw new Error(`Unknown flag --${flag} (try --help)`)
        const { spec: configFlag, modes } = resolved
        let value: number | boolean
        if (configFlag.kind === "boolean") {
          const text = eq !== -1 ? raw.slice(eq + 1) : argv[i + 1]?.startsWith("--") ? "1" : (argv[++i] ?? "1")
          value = parseNumberArg(text) !== 0
        } else {
          value = requireNumber(flag, nextValue())
        }
        for (const mode of modes) (options.config[mode] as Record<string, unknown>)[configFlag.key] = value
        break
      }
    }
  }

  // `--no-4s` models a player who never buys the API, which is what every earlier comparison meant.
  // Ask for the purchase explicitly with `--buy-4s-at <amount>` to measure it.
  // `--tune` measures the no-4S set with the purchase, as a fresh BitNode would see it.
  if (!options.marketData && !options.tune && options.config.no4S.buy4sAtNetWorth === undefined) {
    options.config.no4S.buy4sAtNetWorth = 0
  }

  return options
}

const HELP = `Stock trader benchmark (local Bitburner market model)

Usage: pnpm run test:stock -- [options]

Market
  --capital <n>        Starting home cash (suffixes k/m/b/t/q, default 250m). Commission is a
                       fixed $100 000 per trade, so small accounts are fee-dominated: see
                       docs/stock-trader.md section 7 before testing capital below ~$10m
  --ticks <n>          Stock updates to simulate, 6s each, 1 or more (default 14400 = 24h)
  --node <n>           BitNode number (default 8 so shorts are unlocked)
  --sf8 <level>        Source-File 8 level when not in BitNode 8 (default 3)

Seeds
  --seed <n>           First seed (default 1337)
  --seeds <n>          Number of seeds to run, same config (default 1); spaced by 9973
  --seed-stream <n>    Draw the seeds from deterministic pseudo-random stream n instead of the
                       fixed stride. Same stream and count always give the same seeds, a shorter
                       run is a prefix of a longer one, and this is what the GUI uses
  --seed-range <a-b>   Run exactly seeds a..b inclusive, e.g. --seed-range 1-100

Config overrides (defaults come from src/libraries/stock/config.ts)
  The strategy keeps two sets of settings and uses the with-4S one whenever 4S is owned. A plain
  flag sets both sets; prefix it with 4s- or no4s- to set one, e.g. --no4s-entry-edge 0.004.
  --history-ticks and --buy-4s-at only exist in the no-4S set. Defaults below are with-4S.
  --entry-edge <f>          Min |(2*forecast-1)*volatility| for a company to get money (default 0.0025)
  --exit-edge <f>           Close when the edge falls to this (default 0)
  --max-positions <n>       Most companies held at once (default 8)
  --max-weight <f>          Most of net worth in one company (default 1)
  --max-share-fraction <f>  Fraction of getMaxShares() per company (default 1)
  --rotation <f>            A swap must earn back this many round trips (default 16)
  --impact <f>              Scale on the modelled forecast impact of our own trades, 0 = ignore (default 1)
  --min-new-weight <f>      Smallest share of net worth worth opening a position for (default 0.02)
  --slices <n>              Cash is handed out in this many slices per update (default 40)
  --reserve <f>             Cash kept back as a share of net worth (default 0.01)
  --money-keep <n>          Cash kept back in dollars; the larger reserve wins (default 0)
  --min-shares <n>          Skip orders below this size (default 50)
  --shorts <0|1>            Enable short positions
  --buy-4s-at <n>           Buy the 4S TIX API once net worth reaches n (default 50b in game,
                            0 under --no-4s)
  --no4s-entry-edge <f>     Entry threshold of the no-4S set (default 0.005)
  --no4s-rotation <f>       Rotation hurdle of the no-4S set (default 32)
  --history-ticks <n>       Updates used to estimate edge and volatility without 4S (default 120)
  --idle-fraction <f>       Entry bar for otherwise idle cash, as a fraction of the entry bar (default 0.6)
  --variance <f>            Weight on the variance drag of log growth in the allocation (default 1)
  --stop-loss <f>           Close a position once price moves this fraction against its average
                            entry, e.g. 0.08; 0 disables it (default 0)
  --relever-short <f>       Cover a winning short once this share of its value is locked-up profit,
                            so the cash goes back to work; with 4S only on a cycle update (default
                            0.15 with 4S, 0 without)
  --no-4s                   Model a player without 4S Market Data: no forecasts or volatilities,
                            so they are estimated from prices and the market cycle
  --influence <n>           Model hacking influence: n stock-flagged grow (long) or hack (short)
                            events per update on each held company's server, each moving its hidden
                            forecast target 0.1 our way (default 0; see libraries/stock/influence.ts)
  --hack-ram <size>         Model the batcher next to the trader: a farm of this much RAM (4096,
                            16tb, 1pb) batches the company servers the trader asks for, with the
                            shipped target analysis and scheduler. Also runs the same seeds without
                            it and prints the paired difference (default 0 = no batcher)
  --hack-level <n>          Hacking level of that batcher, constant for the run (default 500)
  --hack-cores <n>          Cores of the host it runs on (default 1)
  --hack-money-mult <f>     The BitNode's ScriptHackMoney (default 0.3 in BitNode 8, else 1)
  --hack-schedule <s>       lanes (default): many company servers batched at once, each with its
                            own share of the RAM, as batch.js does now; sequential: the whole farm
                            on one server per cycle (batch.js stock-sequential)
  --hack-capacity           Print what that batcher delivers per company server, and check it
                            against one real cycle of the batch pipeline on the batch simulator
  --compare                 Also run the shipped defaults on the same seeds and print the
                            difference, plus the same-seed (paired) ratio and its 95% interval

Genetic tuning (searches the config for you, on the seeds given above)
  --tune               Run the search instead of a single config, for both sets in one go:
                       first the with-4S set on runs with 4S, then the no-4S set on runs without
                       it (which switch to the tuned with-4S set once they buy the API). Trains on
                       the seeds from --seed-range/--seed-stream/--seeds, then checks each winner
                       against the shipped defaults on held-back seeds the search never saw
  --generations <n>    Generations to breed (default 6)
  --population <n>     Genomes per generation, at least 2 (default 6)
  --tune-seed <n>      Seed for the search's own random stream (default 1)

Reporting
  --baseline <mode>    none | filtered | all (buy-and-hold reference, default filtered)
  --headroom           Print the ideal frictionless ceiling for this horizon next to the run, and
                       how much of it the run captured. The ceiling is not reachable: tracking the
                       strongest edges means following a set that changes every few updates, and
                       the printout prices that turnover
  --symbols <n>        Per-symbol rows in single-seed output (default 10)
  --json               Machine-readable output
  --quiet              One line per run, no tables
  --selftest           Verify the market model against game formulas
  --help               Show this help

Grid sweeps (runs every combination across all seeds)
  --grid entry-edge=0.002,0.0025,0.003 --grid max-positions=3,4,5
  (4s-/no4s- prefixes work here too)

GUI: pnpm run stock:viz  ->  open bench/stock/stockTraderViz.html
`

function seedList(options: CliOptions): number[] {
  if (options.seedRange) {
    const seeds: number[] = []
    for (let seed = options.seedRange.from; seed <= options.seedRange.to; seed++) seeds.push(seed)
    return seeds
  }
  // A stream draws the same seeds the GUI uses for the same stream and count.
  if (options.seedStream !== null) return randomSeeds(options.seedStream, options.seeds)
  return Array.from({ length: options.seeds }, (_, i) => options.seed + i * SEED_STRIDE)
}

function runSeeds(options: CliOptions, config: StockTraderConfigsInput): BenchResult[] {
  return seedList(options).map((seed) =>
    runTraderScenario({
      seed,
      capital: options.capital,
      ticks: options.ticks,
      config,
      bitNode: options.bitNode,
      ownedSf8: options.ownedSf8,
      marketData: options.marketData,
      influence: options.influence,
      hackSide: hackSideOf(options),
    })
  )
}

/** Space-grouped digits: 12502852 -> "12 502 852". Used for every exact number the CLI prints. */
function groupDigits(value: number, digits = 0): string {
  if (!Number.isFinite(value)) return "n/a"
  const [whole, fraction] = value.toFixed(digits).split(".")
  const grouped = whole.replace(/\B(?=(\d{3})+$)/g, " ")
  return fraction === undefined ? grouped : `${grouped}.${fraction}`
}

const moneyDigits = (value: number): number => (Math.abs(value) < 100 && value % 1 !== 0 ? 2 : 0)
const money = (value: number, digits?: number): string =>
  `${value < 0 ? "-" : ""}$${groupDigits(Math.abs(value), digits ?? moneyDigits(value))}`
const count = (value: number): string => groupDigits(value, 0)
const pct = (value: number): string => `${groupDigits(value * 100, 2)}%`
const signedPct = (value: number): string => `${value >= 0 ? "+" : "-"}${groupDigits(Math.abs(value) * 100, 2)}%`
/** Early growth, in log growth per 1000 updates (BenchResult.earlyGrowth). */
const slope = (value: number): string => value.toFixed(3)
const signedSlope = (value: number): string => `${value >= 0 ? "+" : "-"}${Math.abs(value).toFixed(3)}`
const signedMoney = (value: number): string => `${value >= 0 ? "+" : "-"}${money(Math.abs(value))}`
const pad = (text: string, width: number, align: "left" | "right" = "right"): string =>
  align === "right" ? text.padStart(width) : text.padEnd(width)
const tableRow = (
  cells: readonly (string | number)[],
  widths: readonly number[],
  aligns: readonly ("left" | "right")[]
): string => cells.map((cell, i) => pad(String(cell), widths[i], aligns[i])).join("  ")

function gameHours(ticks: number): number {
  return (ticks * MS_PER_STOCK_UPDATE) / 3_600_000
}

function seedLabel(options: CliOptions): string {
  const count = `${options.seeds} seed${options.seeds === 1 ? "" : "s"}`
  if (options.seedRange) return `seeds ${options.seedRange.from}-${options.seedRange.to} (${count})`
  if (options.seedStream !== null) return `seed stream ${options.seedStream} (${count})`
  return `seed ${options.seed} (${count})`
}

function printHeader(options: CliOptions, config: StockTraderConfigsInput): void {
  const sim = new StockMarketSim({ seed: options.seed, cash: options.capital })
  const ns = createNsStub(sim, {
    bitNode: options.bitNode,
    ownedSf8: options.ownedSf8,
    marketData: options.marketData,
  })
  console.log("=== stock trader benchmark (bitburner-src market model) ===")
  console.log(
    `market   ${sim.stocks.length} symbols | ${MS_PER_STOCK_UPDATE / 1000}s per update | 75-update cycles | ` +
      `commission ${money(STOCK_MARKET_COMMISSION)}`
  )
  console.log(
    `run      ${seedLabel(options)} | capital ${money(options.capital)} | ` +
      `${count(options.ticks)} updates (${gameHours(options.ticks).toFixed(1)}h) | BitNode ${options.bitNode}`
  )
  console.log(`strategy ${buildConfigSummary(ns as never, config)}`)
  const hackSide = hackSideOf(options)
  if (hackSide) {
    console.log(
      `hacking  ${ramLabel(hackSide.ramGb)} batcher at hack level ${hackSide.hackLevel}, ${hackSide.cores} core(s), ` +
        `hack money x${hackSide.hackMoneyMult}: batches the company servers the trader asks for, ` +
        (hackSide.mode === "sequential" ? "one at a time" : "in lanes side by side")
    )
  } else if (options.influence > 0) {
    console.log(`hacking  ${options.influence} stock-flagged grow/hack events per update on each held company's server`)
  }
}

/** What the modelled batcher delivered, averaged over the runs. */
function printHackSide(results: readonly BenchResult[]): void {
  const runs = results.filter((result) => result.hackSide)
  if (runs.length === 0) return
  const events = new Map<string, number>()
  let total = 0
  let stale = 0
  let cycles = 0
  for (const result of runs) {
    for (const [symbol, landed] of Object.entries(result.hackSide!.events)) {
      events.set(symbol, (events.get(symbol) ?? 0) + landed / runs.length)
      total += landed
    }
    stale += result.hackSide!.staleEvents
    cycles += result.hackSide!.cycles / runs.length
  }
  const top = [...events.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8)
  console.log(
    `hacking ${count(cycles)} batch cycles avg | forecast nudges ` +
      (top.length > 0 ? top.map(([symbol, landed]) => `${symbol} ${count(landed)}`).join(", ") : "none") +
      (total > 0 ? ` | ${pct(stale / total)} landed after the trader had changed sides` : "")
  )
}

/** `--hack-capacity`: the batcher's reach, and one real batch cycle per server to check it. */
async function printHackCapacity(options: CliOptions): Promise<number> {
  const setup = hackSideOf(options)
  if (!setup) {
    console.error("error: --hack-capacity needs --hack-ram")
    return 2
  }
  const hosts = hackSideCapacity(setup)
  console.log(
    `batcher  ${ramLabel(setup.ramGb)} at hack level ${setup.hackLevel}, ${setup.cores} core(s), hack money x${setup.hackMoneyMult}`
  )
  console.log(
    "nudges are stock-flagged hack/grow events: each moves the company's hidden forecast target 0.1.\n" +
      "Pinning a forecast takes about 500 (50 points of travel); holding it about 0.3 per update.\n"
  )
  if (hosts.length === 0) {
    console.log("no company server is hackable at this level")
    return 0
  }
  console.log(
    tableRow(
      [
        "server",
        "stock",
        "nudges/update",
        "nudges/cycle",
        "cycle",
        "batches",
        "steal",
        "chance",
        "to pin",
        "real cycle",
      ],
      [18, 6, 14, 13, 9, 8, 8, 7, 9, 26],
      ["left", "left", "right", "right", "right", "right", "right", "right", "right", "right"]
    )
  )
  let worst = 0
  for (const host of hosts.slice(0, 12)) {
    const perUpdate = host.eventsPerSecond * (MS_PER_STOCK_UPDATE / 1000)
    const check = await checkHackSideCycle(setup, host.serverName)
    const measured = (check.hackEvents + check.growEvents) / 2
    const off = host.eventsPerCycle > 0 ? measured / host.eventsPerCycle - 1 : 0
    worst = Math.max(worst, Math.abs(off))
    const pinUpdates = 500 / perUpdate
    console.log(
      tableRow(
        [
          host.serverName,
          host.symbol,
          perUpdate.toFixed(3),
          host.eventsPerCycle.toFixed(1),
          `${host.cycleSeconds.toFixed(1)}s`,
          count(host.batches),
          pct(host.stealShare),
          pct(host.hackChance),
          pinUpdates * (MS_PER_STOCK_UPDATE / 1000) < 3600 * 48
            ? `${((pinUpdates * (MS_PER_STOCK_UPDATE / 1000)) / 3600).toFixed(1)}h`
            : "never",
          `${measured.toFixed(1)} in ${check.actualCycleSeconds.toFixed(1)}s (${signedPct(off)})`,
        ],
        [18, 6, 14, 13, 9, 8, 8, 7, 9, 26],
        ["left", "left", "right", "right", "right", "right", "right", "right", "right", "right"]
      )
    )
  }
  console.log(
    `\n"real cycle" runs the shipped batch pipeline once on the batch simulator and counts the money its` +
      `\nhacks and grows moved; the hack rolls are random, so a few percent either way is one cycle's luck.` +
      `\nworst gap ${pct(worst)}`
  )
  return 0
}

/** Guards that explain a run which cannot mean anything. Printed in every mode, including --quiet. */
function printWarnings(options: CliOptions, configs: StockTraderConfigs): void {
  const merged = options.marketData ? configs.with4S : configs.no4S
  if (options.capital <= merged.moneyKeep) {
    console.log(
      `warning  capital (${money(options.capital)}) is at or below money-keep (${money(merged.moneyKeep)}); ` +
        `the strategy cannot open positions. Raise --capital or lower --money-keep.`
    )
  }
  if (!options.marketData && options.ticks <= merged.historyTicks) {
    console.log(
      `warning  the price-history estimate needs ${merged.historyTicks + 1} prices to fill its window; ` +
        (options.ticks < 4
          ? `with ${options.ticks} update(s) it never collects enough samples, so the run stays entirely in cash.`
          : `with ${options.ticks} updates it only trades on a partial window ` +
            `(full window reached at update ${merged.historyTicks + 1}).`)
    )
  }
  if (options.ticks < 2) {
    console.log("warning  1 update is a single decision; there is nothing to chart and the result is one draw")
  }
}

function printRun(result: BenchResult, options: CliOptions): void {
  console.log(`\n--- seed ${result.seed} ---`)
  console.log(`net worth        ${money(result.finalNetWorth)}  (start ${money(result.capital)})`)
  console.log(`profit           ${signedMoney(result.profit)}  (${signedPct(result.returnPct)})`)
  console.log(
    `max drawdown     -${pct(result.maxDrawdownPct)}  (${signedMoney(-result.maxDrawdown)})  peak ${money(result.peakNetWorth)}`
  )
  console.log(`cash / positions ${money(result.finalCash)} / ${money(result.finalPositionsValue)}`)
  console.log(
    `trades           ${count(result.trades)} (${count(result.buys)} buy, ${count(result.sells)} sell, ` +
      `${count(result.shorts)} short, ${count(result.covers)} cover)`
  )
  console.log(`commission       ${money(result.commissionPaid)}`)
  if (result.marketDataSpend > 0) {
    console.log(`4S API bought    ${money(result.marketDataSpend)} (spent, so it is not in net worth)`)
  }
  console.log(`realized / unreal ${signedMoney(result.realizedProfit)} / ${signedMoney(result.unrealizedProfit)}`)
  console.log(
    `win rate         ${result.winRate === null ? "n/a" : pct(result.winRate)} of ${result.sells + result.covers} closed legs`
  )
  console.log(`avg hold         ${result.avgHoldTicks === null ? "n/a" : `${result.avgHoldTicks.toFixed(1)} updates`}`)
  console.log(
    `exposure         ${pct(result.exposureAvgPct)} avg | ${pct(result.flatTickPct)} flat | ${result.avgOpenPositions.toFixed(1)} symbols avg`
  )

  const traded = result.perSymbol.filter((s) => s.trades > 0)
  if (traded.length > 0 && options.symbols > 0) {
    console.log("\nsymbol   trades         P/L  position")
    const rows = traded.slice(0, options.symbols)
    const worst = traded.slice(-Math.min(options.symbols, traded.length)).filter((s) => !rows.includes(s))
    for (const row of [...rows, ...worst]) {
      const position =
        row.openShares > 0
          ? `L ${count(row.openShares)}`
          : row.openShortShares > 0
            ? `S ${count(row.openShortShares)}`
            : "-"
      console.log(
        `${pad(row.symbol, 6, "left")} ${pad(count(row.trades), 7)} ${pad(signedMoney(row.profit), 16)}  ${position}`
      )
    }
  }
}

function printAggregate(results: readonly BenchResult[], label: string): void {
  const stats = aggregate(results)
  console.log(`\n--- ${label} (${stats.runs} run${stats.runs === 1 ? "" : "s"}) ---`)
  console.log(
    `return  mean ${signedPct(stats.meanReturnPct)} | median ${signedPct(stats.medianReturnPct)} | ` +
      `std ${pct(stats.stdReturnPct)} | min ${signedPct(stats.minReturnPct)} | max ${signedPct(stats.maxReturnPct)}`
  )
  console.log(
    `growth  ${slope(stats.meanEarlyGrowth)} log per 1000 updates up to ${money(EARLY_GROWTH_TARGET)} | ` +
      `${stats.reachedTarget}/${stats.runs} reached it` +
      (stats.medianUpdatesToTarget === null ? "" : `, median ${groupDigits(stats.medianUpdatesToTarget)} updates`)
  )
  console.log(`risk    mean max drawdown -${pct(stats.meanMaxDrawdownPct)} | worst -${pct(stats.worstMaxDrawdownPct)}`)
  console.log(
    `capital ${pct(stats.meanExposurePct)} of net worth in positions | ${pct(stats.meanFlatTickPct)} of ticks flat` +
      (stats.meanTrades > 0 && stats.meanExposurePct < 0.5 ? "  <- share caps bind: extra time cannot compound" : "")
  )
  console.log(
    `churn   ${count(stats.meanTrades)} trades avg | ${money(stats.meanCommission)} commission avg | net worth ${money(stats.meanNetWorth)} avg`
  )
}

/**
 * Fees are a fixed $100k per transaction, so their share of the account falls as capital rises, and
 * on small-capital runs they decide the result. Measured on the model (1000 updates): $100m with 4S
 * pays ~7% of capital in fees and gains +350%; $30m without 4S pays ~56% and loses 8%; $10m without
 * 4S pays ~108% and loses 96%.
 */
function warnFeeShare(results: readonly BenchResult[]): void {
  if (results.length === 0) return
  const stats = aggregate(results)
  if (stats.meanTrades === 0) return
  const share = stats.meanCommission / Math.max(1, results[0].capital)
  if (share > 0.25) {
    console.log(
      `warning  commission averaged ${pct(share)} of the starting capital (${money(stats.meanCommission)}): ` +
        `at this size the run measures fee drag as much as the strategy. Use more capital, ` +
        `fewer --max-positions, or a higher entry edge.`
    )
  }
}

/** `better` and `baseline` name the two configs, so the ratio reads in the right direction. */
function printPaired(stats: PairedStats, better: string, baseline: string): void {
  const ratio = (value: number): string => `${value >= 100 ? groupDigits(Math.round(value)) : value.toFixed(2)}x`
  const verdict =
    stats.growthLow > 0
      ? `${better} grows faster early on (95% interval excludes 0)`
      : stats.growthHigh < 0
        ? `${baseline} grows faster early on (95% interval excludes 0)`
        : `no measurable difference in early growth (interval spans 0)`
  console.log(
    `\npaired  early growth ${better} - ${baseline}, same seed: ${stats.growthWins}/${stats.runs} seeds faster | ` +
      `${signedSlope(stats.growthDiff)} log per 1000 updates (95% ${signedSlope(stats.growthLow)} - ${signedSlope(stats.growthHigh)})`
  )
  console.log(
    `        final net worth ratio ${better} / ${baseline}, same seed: ${stats.wins}/${stats.runs} seeds better | ` +
      `geometric mean ${ratio(stats.geometricRatio)} (95% ${ratio(stats.lowRatio)} - ${ratio(stats.highRatio)}) | ` +
      `median ${ratio(stats.medianRatio)}`
  )
  console.log(`verdict ${verdict}`)
}

function printSeedTable(results: readonly BenchResult[]): void {
  console.log("\n      seed          return    maxDD    trades        commission             net worth")
  for (const result of results) {
    console.log(
      tableRow(
        [
          result.seed,
          signedPct(result.returnPct),
          `-${pct(result.maxDrawdownPct)}`,
          count(result.trades),
          money(result.commissionPaid),
          money(result.finalNetWorth),
        ],
        [10, 16, 9, 9, 18, 21],
        ["right", "right", "right", "right", "right", "right"]
      )
    )
  }
}

interface GridRow {
  config: StockTraderConfigsInput
  /** The swept value per grid entry, in `options.grid` order. */
  values: number[]
  stats: Aggregate
}

/** Every combination of the grid entries on top of the base sets. */
function gridConfigs(options: CliOptions): { config: StockTraderConfigsInput; values: number[] }[] {
  let rows: { config: CliConfigs; values: number[] }[] = [
    { config: { with4S: { ...options.config.with4S }, no4S: { ...options.config.no4S } }, values: [] },
  ]
  for (const entry of options.grid) {
    const next: typeof rows = []
    for (const row of rows) {
      for (const value of entry.values) {
        const config: CliConfigs = { with4S: { ...row.config.with4S }, no4S: { ...row.config.no4S } }
        for (const mode of entry.modes) (config[mode] as Record<string, unknown>)[entry.key] = value
        next.push({ config, values: [...row.values, value] })
      }
    }
    rows = next
  }
  return rows
}

function printGrid(rows: readonly GridRow[], options: CliOptions): void {
  console.log(`\n--- grid sweep: ${rows.length} configs x ${options.seeds} seeds, ranked by early growth ---`)
  const headers = [
    ...options.grid.map((g) => g.flag),
    "growth/1k",
    "mean",
    "median",
    "std",
    "meanDD",
    "trades",
    "commission",
  ]
  const aligns: ("left" | "right")[] = headers.map(() => "right")
  const configText = (value: number): string => (Number.isInteger(value) ? groupDigits(value) : String(value))
  const body = rows.map((row) => [
    ...row.values.map((value) => configText(value)),
    slope(row.stats.meanEarlyGrowth),
    signedPct(row.stats.meanReturnPct),
    signedPct(row.stats.medianReturnPct),
    pct(row.stats.stdReturnPct),
    `-${pct(row.stats.meanMaxDrawdownPct)}`,
    count(row.stats.meanTrades),
    money(row.stats.meanCommission),
  ])
  const widths = headers.map((header, i) =>
    Math.max(header.length, 10, ...body.map((cells) => (cells[i] ?? "").length))
  )
  console.log(tableRow(headers, widths, aligns))
  console.log("-".repeat(widths.reduce((a, b) => a + b, 0) + 2 * (widths.length - 1)))

  for (const cells of body) console.log(tableRow(cells, widths, aligns))
}

// ---------------------------------------------------------------------------
// Genetic tuning
// ---------------------------------------------------------------------------

function printGenome(genome: StockGenome, specs: readonly StockGeneSpec[]): string {
  return specs
    .map((spec) => {
      const value = genome[spec.key]
      const text =
        spec.kind === "bool"
          ? value
            ? "on"
            : "off"
          : spec.kind === "int"
            ? String(value ?? 0)
            : Number(value ?? 0).toFixed(spec.digits)
      return `${spec.label} ${text}`
    })
    .join(", ")
}

function printTuneRows(report: TuneGeneration, specs: readonly StockGeneSpec[], started: number): void {
  const headers = ["rank", ...specs.map((spec) => spec.label), "growth/1k", "+-se", "vs default", "maxDD"]
  const body = report.rows.map((row) => [
    String(row.rank),
    ...specs.map((spec) => {
      const value = row.genome[spec.key]
      return spec.kind === "bool"
        ? value
          ? "on"
          : "off"
        : spec.kind === "int"
          ? String(value)
          : Number(value).toFixed(spec.digits)
    }),
    slope(row.score.earlyGrowth),
    `+-${slope(row.score.se)}`,
    row.gain ? `${signedSlope(row.gain.diff)} +-${slope(row.gain.se)}` : "-",
    `-${pct(row.score.meanDrawdownPct)}`,
  ])
  const widths = headers.map((header, i) => Math.max(header.length, ...body.map((cells) => (cells[i] ?? "").length)))
  const aligns: ("left" | "right")[] = headers.map(() => "right")
  const leader = report.rows[0]
  console.log(
    `\ngen ${report.index}/${report.generations}  best ${slope(leader.score.earlyGrowth)}/1k updates` +
      (leader.gain ? ` (${signedSlope(leader.gain.diff)} vs default)` : "") +
      `  [${report.cached} reused, ${report.evaluated} measured]` +
      (report.improved ? "  <- new best" : "")
  )
  console.log(tableRow(headers, widths, aligns))
  console.log("-".repeat(widths.reduce((a, b) => a + b, 0) + 2 * (widths.length - 1)))
  for (const cells of body) console.log(tableRow(cells, widths, aligns))
  console.log(`elapsed ${((performance.now() - started) / 1000).toFixed(1)}s`)
}

interface TunePhaseResult {
  /** The winner's settings for this set, or the base set when the search found nothing better. */
  config: Partial<StockTraderConfig>
  genome: StockGenome
  tuned: GenomeScore
  baseline: GenomeScore
  gain: PairedGain | null
}

/**
 * Search one set. `others` is the rest of the config: in the no-4S phase that is the tuned with-4S
 * set, because a run that buys the API trades on it from then on.
 */
function tunePhase(
  options: CliOptions,
  mode: StockDataMode,
  others: CliConfigs,
  trainSeeds: readonly number[],
  started: number
): TunePhaseResult {
  const specs = stockGeneSpecs(mode)
  const tuner = new StockTuner({
    mode,
    specs,
    population: options.population,
    generations: options.generations,
    seed: options.tuneSeed,
    trainSeeds,
  })
  const marketData = mode === "with4S"
  console.log(`\n=== ${marketData ? "with 4S: the published forecast" : "without 4S: edges estimated from prices"} ===`)
  console.log(`genes    ${specs.map((spec) => `${spec.label} ${spec.min}-${spec.max}`).join(", ")}`)

  const configFor = (genome: StockGenome): CliConfigs => ({
    ...others,
    [mode]: tuner.config(genome, others[mode]),
  })
  const runGenome = (genome: StockGenome, seeds: readonly number[]): GenomeScore => {
    const config = configFor(genome)
    const results = seeds.map((seed) =>
      runTraderScenario({
        seed,
        capital: options.capital,
        ticks: options.ticks,
        config,
        bitNode: options.bitNode,
        ownedSf8: options.ownedSf8,
        marketData,
        influence: options.influence,
        hackSide: hackSideOf(options),
      })
    )
    return scoreGenome(genomeKey(genome, specs), results)
  }

  while (!tuner.finished) {
    const scores = new Map<string, GenomeScore>()
    for (const item of tuner.pending()) scores.set(item.key, runGenome(item.genome, trainSeeds))
    printTuneRows(tuner.commit(scores), specs, started)
  }

  const best = tuner.best
  if (!best) throw new Error("the search produced no genome")
  const tuned = runGenome(best.genome, tuner.validationSeeds)
  const baseline = runGenome(tuner.defaultGenome, tuner.validationSeeds)
  const gain = pairedGain(tuned.results, baseline.results)

  console.log(`\nvalidated on ${count(tuner.validationSeeds.length)} held-back seeds:`)
  console.log(
    `  tuned    ${slope(tuned.earlyGrowth)}/1k +-${slope(tuned.se)}  ` +
      `final median ${signedPct(tuned.medianGrowthPct)}  maxDD -${pct(tuned.meanDrawdownPct)}`
  )
  console.log(
    `  default  ${slope(baseline.earlyGrowth)}/1k +-${slope(baseline.se)}  ` +
      `final median ${signedPct(baseline.medianGrowthPct)}  maxDD -${pct(baseline.meanDrawdownPct)}`
  )
  if (gain) {
    console.log(
      `  paired   ${signedSlope(gain.diff)} +-${slope(gain.se)} log per 1000 updates, ` +
        `faster on ${count(gain.wins)}/${count(gain.runs)} seeds`
    )
  }
  console.log(`best ${mode} genome: ${printGenome(best.genome, specs)}`)
  return { config: configFor(best.genome)[mode], genome: best.genome, tuned, baseline, gain }
}

function runTune(options: CliOptions): number {
  // Tuning on one seed is meaningless: the fitness would be a single market's opinion. When
  // the caller did not ask for a seed set, use a contiguous block so a run is still a search.
  const requested = seedList(options)
  const trainSeeds = requested.length >= 4 ? requested : Array.from({ length: 16 }, (_, i) => options.seed + i)
  const merged = mergeStockTraderConfigs(options.config)
  const started = performance.now()

  console.log("=== stock trader tuner (bitburner-src market model) ===")
  console.log(
    `market   ${new StockMarketSim({ seed: trainSeeds[0], cash: options.capital }).stocks.length} symbols | ` +
      `${MS_PER_STOCK_UPDATE / 1000}s per update | 75-update cycles | commission ${money(STOCK_MARKET_COMMISSION)}`
  )
  console.log(
    `run      ${seedLabel(options)} | capital ${money(options.capital)} | ` +
      `${count(options.ticks)} updates (${gameHours(options.ticks).toFixed(1)}h) | BitNode ${options.bitNode}`
  )
  console.log(
    `search   two sets, ${options.population} genomes x ${options.generations} generations each, ` +
      `${trainSeeds.length} training seed${trainSeeds.length === 1 ? "" : "s"} | search seed ${options.tuneSeed}`
  )
  console.log(
    `fitness  early growth: log growth per 1000 updates until ${money(EARLY_GROWTH_TARGET)}, tie-break lower drawdown`
  )
  if (merged.with4S.moneyKeep > 0)
    console.log(`fixed    money keep ${money(merged.with4S.moneyKeep)}, min shares ${count(merged.with4S.minShares)}`)

  const with4S = tunePhase(options, "with4S", options.config, trainSeeds, started)
  const no4S = tunePhase(options, "no4S", { ...options.config, with4S: with4S.config }, trainSeeds, started)

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          with4S: { genome: with4S.genome, tuned: with4S.tuned, baseline: with4S.baseline, gain: with4S.gain },
          no4S: { genome: no4S.genome, tuned: no4S.tuned, baseline: no4S.baseline, gain: no4S.gain },
        },
        null,
        2
      )
    )
  }
  console.log(`\nelapsed ${((performance.now() - started) / 1000).toFixed(1)}s`)
  return 0
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function main(): number | Promise<number> {
  let options: CliOptions
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`)
    return 2
  }

  if (options.help) {
    console.log(HELP)
    return 0
  }

  if (options.selfTest) {
    const failures = runSelfTest()
    if (failures.length > 0) {
      console.error(`self-test FAILED (${failures.length})`)
      for (const failure of failures) console.error(`  - ${failure}`)
      return 1
    }
    console.log("self-test OK")
    return 0
  }

  if (options.hackCapacity) return printHackCapacity(options)

  const started = performance.now()
  try {
    if (options.tune) {
      if (options.grid.length > 0) throw new Error("--tune searches the config itself; it does not combine with --grid")
      return runTune(options)
    }
    if (options.grid.length > 0) {
      const rows: GridRow[] = gridConfigs(options).map(({ config, values }) => ({
        config,
        values,
        stats: aggregate(runSeeds(options, config)),
      }))
      rows.sort((a, b) => b.stats.meanEarlyGrowth - a.stats.meanEarlyGrowth)

      if (options.json) {
        console.log(
          JSON.stringify(
            rows.map((row) => ({ config: row.config, stats: row.stats })),
            null,
            2
          )
        )
      } else {
        if (!options.quiet) printHeader(options, options.config)
        printGrid(rows, options)
        console.log(`\nelapsed ${((performance.now() - started) / 1000).toFixed(2)}s`)
      }
      return 0
    }

    const results = runSeeds(options, options.config)
    // --compare measures the shipped defaults on the same seeds, so a config change can be judged
    // by the paired ratio instead of two noisy means. A run that will not buy the 4S API (the
    // `--no-4s` default, or `--buy-4s-at 0`) is compared against defaults that also do not buy it,
    // otherwise the pair measures a policy change as well as the setting under test.
    const compareConfig: StockTraderConfigsInput =
      options.config.no4S.buy4sAtNetWorth === 0 ? { no4S: { buy4sAtNetWorth: 0 } } : {}
    const comparisons = options.compare
      ? [{ label: "shipped defaults", results: runSeeds(options, compareConfig) }]
      : []
    // A batcher is judged against the same trader, same seeds, with no batcher.
    if (hackSideOf(options)) {
      comparisons.push({ label: "without hacking", results: runSeeds({ ...options, hackRamGb: 0 }, options.config) })
    }
    // The baseline is measured on every seed, not on one: a buy-and-hold return varies enormously
    // between markets, so one seed's hold cannot be compared with a multi-seed strategy mean.
    const runHold = (filtered: boolean) =>
      seedList(options).map((seed) =>
        runHoldBaseline(
          {
            seed,
            capital: options.capital,
            ticks: options.ticks,
            config: options.config,
            bitNode: options.bitNode,
            ownedSf8: options.ownedSf8,
            marketData: options.marketData,
            influence: options.influence,
          },
          filtered
        )
      )
    const baselineFiltered = options.baseline === "none" ? null : runHold(true)
    const baselineAll = options.baseline === "all" ? runHold(false) : null

    if (options.json) {
      const stripCurve = ({ equityCurve: _curve, ...rest }: BenchResult): Omit<BenchResult, "equityCurve"> => rest
      console.log(
        JSON.stringify(
          {
            options,
            config: mergeStockTraderConfigs(options.config),
            aggregate: aggregate(results),
            runs: results.map(stripCurve),
            comparisons: comparisons.map((entry) => ({
              label: entry.label,
              aggregate: aggregate(entry.results),
              paired: results.length > 1 ? pairResults(results, entry.results) : null,
            })),
            baselines: {
              holdFiltered: baselineFiltered
                ? { aggregate: aggregate(baselineFiltered), runs: baselineFiltered.map(stripCurve) }
                : null,
              holdAll: baselineAll ? { aggregate: aggregate(baselineAll), runs: baselineAll.map(stripCurve) } : null,
            },
          },
          null,
          2
        )
      )
      return 0
    }

    if (!options.quiet) printHeader(options, options.config)
    printWarnings(options, mergeStockTraderConfigs(options.config))

    if (options.quiet) {
      for (const result of results) {
        console.log(
          `seed ${String(result.seed).padStart(10)}  ${signedPct(result.returnPct).padStart(16)}  ` +
            `dd -${pct(result.maxDrawdownPct)}  trades ${count(result.trades).padStart(9)}  ${money(result.finalNetWorth)}`
        )
      }
    } else if (results.length === 1) {
      printRun(results[0], options)
    } else {
      printSeedTable(results)
    }

    if (results.length > 1) printAggregate(results, "all seeds")
    printHackSide(results)
    warnFeeShare(results)

    for (const comparison of comparisons) {
      printAggregate(comparison.results, comparison.label)
      const mine = aggregate(results)
      const theirs = aggregate(comparison.results)
      console.log(
        `\n${comparison.label} -> this config: mean ${signedPct(theirs.meanReturnPct)} -> ${signedPct(mine.meanReturnPct)} ` +
          `(${theirs.meanReturnPct !== 0 ? `${(mine.meanReturnPct / theirs.meanReturnPct).toFixed(2)}x` : "n/a"}), ` +
          `trades ${count(theirs.meanTrades)} -> ${count(mine.meanTrades)}`
      )
      if (results.length > 1) {
        const paired = pairResults(results, comparison.results)
        if (paired) printPaired(paired, "this config", comparison.label)
      }
    }

    if (baselineFiltered) {
      const hold = aggregate(baselineFiltered)
      console.log(
        `\nbaseline hold (filtered)  mean ${signedPct(hold.meanReturnPct)}  median ${signedPct(hold.medianReturnPct)}  ` +
          `max dd -${pct(hold.meanMaxDrawdownPct)}  trades ${count(hold.meanTrades)}  ` +
          `(${baselineFiltered.length} seed${baselineFiltered.length === 1 ? "" : "s"})`
      )
    }
    if (baselineAll) {
      const hold = aggregate(baselineAll)
      console.log(
        `baseline hold (all)       mean ${signedPct(hold.meanReturnPct)}  median ${signedPct(hold.medianReturnPct)}  ` +
          `max dd -${pct(hold.meanMaxDrawdownPct)}  trades ${count(hold.meanTrades)}  ` +
          `(${baselineAll.length} seed${baselineAll.length === 1 ? "" : "s"})`
      )
    }

    if (options.headroom) {
      // A fixed reference: four equal slots holding the strongest edges, and one slot at full weight.
      const slots = 4
      const report = measureHeadroom(
        {
          seed: options.seed,
          ticks: options.ticks,
          capital: options.capital,
          bitNode: options.bitNode,
          ownedSf8: options.ownedSf8,
        },
        slots
      )
      const achieved = logGrowth(results)
      console.log(
        `\nheadroom  ideal ${slots}-slot trader with no costs: ${signedPct(Math.expm1(report.top4Log))}` +
          `   ideal 1-slot: ${signedPct(Math.expm1(report.top1Log))}`
      )
      console.log(
        `          this run got ${signedPct(Math.expm1(achieved))}, ` +
          `${((achieved / report.top4Log) * 100).toFixed(1)}% of the ideal in log terms`
      )
      console.log(
        `          mean strongest edge ${pct(report.meanMaxEdge)}/update, mean top-${slots} sum ` +
          `${pct(report.meanTop4Edge)}/update, mean spread ${pct(report.meanSpread)}/side`
      )
      console.log(
        `          tracking the ideal needs ${count(report.top4Changes)} swaps at that spread, ` +
          `costing ${pct(-Math.expm1(report.trackingCostLog))} of the portfolio`
      )
      if (options.json) console.log(JSON.stringify({ headroom: report, achievedLogGrowth: achieved }, null, 2))
    }

    console.log(`\nelapsed ${((performance.now() - started) / 1000).toFixed(2)}s`)
    return 0
  } catch (error) {
    console.error(`error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
    return 1
  }
}

const invokedPath = process.argv[1]
const isDirectRun = invokedPath !== undefined && import.meta.url === pathToFileURL(invokedPath).href
if (isDirectRun) {
  void Promise.resolve(main()).then((code) => {
    process.exitCode = code
  })
}
