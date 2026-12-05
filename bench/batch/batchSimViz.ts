/**
 * Batch (HWGW) simulator page: run the shipped batch pipeline against simulated servers and compare
 * the three model fixes the CLI found — no fixes, all three, and each checked fix on its own.
 *
 * Markup and styles live in batchSimViz.html; this module finds its controls by id. Runs happen in
 * module workers (batchSimWorker.ts) that import the same core the CLI uses, so there is one copy of
 * the model on disk. The page passes the worker factory in, because `import.meta.url` only
 * type-checks in a page script and not in this module.
 */
import {
  ALL_FIXES,
  FLAG_SPECS,
  NO_FIXES,
  SERVER_SPECS,
  buildFarm,
  modelChecks,
  pipelineChecks,
  runScenario,
  type BenchFlags,
  type FarmMode,
  type ScenarioResult,
  type ScenarioSpec,
  type SimNodeSpec,
  type SimSample,
  type WorldConfig,
} from "./batchSimCore"
import { DEFAULT_BATCH_OPTIONS } from "../../src/libraries/batchOptions"
import type { BatchSimJob } from "./batchSimWorker"

declare const ToolUi: {
  numberOf(inputOrId: string | Element): number
  setStatus(nodeOrId: string | Element, text: string, kind?: string): void
  setCards(container: string | Element, cards: { k: string; v: string; tone?: string }[]): void
  poolFrom(
    createWorker: () => Worker,
    size: number
  ): {
    map<T>(jobs: unknown[], onProgress?: (done: number, total: number) => void): Promise<T[]>
    terminate(): void
    size: number
  } | null
  coreCount(): number
  persist(key: string, scope?: Element): { save(): void; restore(): boolean; clear(): void }
  format: {
    number(value: number, digits?: number): string
    pct(value: number, digits?: number): string
  }
}

const byId = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T

/** A run plus the variant it stands for, so the table and the chart can label it. */
interface TaggedResult extends ScenarioResult {
  variantId: string
  variantLabel: string
  variantColor: string
  variantRank: number
}

interface Variant {
  id: string
  label: string
  color: string
  /** Stacking order in the charts: higher draws later, so the last line sits on top. */
  rank: number
  flags: BenchFlags
}

// The baseline is deliberately the greyest thing on the chart. The fully-fixed run is white and
// drawn last, so it is always the line on top, and the three single fixes take the blue/orange/green
// triad: far apart in hue and lightness, where blue and violet were not.
const NONE: Variant = { id: "none", label: "no fixes", color: "#5f5f5f", rank: 0, flags: NO_FIXES }
const ALL: Variant = { id: "all", label: "all three", color: "#ffffff", rank: 3, flags: ALL_FIXES }
/** Only used when the ticked set is a mix, so it has to stay apart from all five above. */
const SELECTION_COLOR = "#f472b6"

/** One colour per fix; the chart never draws two series in the same hue. */
const FIX_COLORS: Record<keyof BenchFlags, string> = {
  coreSizing: "#4c9df0",
  scoreThreadFloor: "#ff9e4a",
  prepGrowRamp: "#3ddc84",
  perHostThreads: "#c792ea",
}

/** Short names for a single-fix variant label; the long label is the FLAG_SPECS one. */
const FIX_SHORT: Record<keyof BenchFlags, string> = {
  coreSizing: "cores only",
  scoreThreadFloor: "floor only",
  prepGrowRamp: "prep-ramp only",
  perHostThreads: "per-host ops",
}

/** One word per fix, for the summary card and the selection label, where the long names wrap. */
const FIX_TAG: Record<keyof BenchFlags, string> = {
  coreSizing: "cores",
  scoreThreadFloor: "floor",
  prepGrowRamp: "ramp",
  perHostThreads: "per-host",
}

function flagsShort(flags: BenchFlags): string {
  const count = FLAG_SPECS.filter((spec) => flags[spec.key]).length
  if (count === 0) return "none"
  if (count === FLAG_SPECS.length) return "all four"
  if (sameFlags(flags, ALL_FIXES)) return "all three"
  return FLAG_SPECS.filter((spec) => flags[spec.key])
    .map((spec) => FIX_TAG[spec.key])
    .join(" + ")
}

function sameFlags(a: BenchFlags, b: BenchFlags): boolean {
  return (
    a.coreSizing === b.coreSizing &&
    a.scoreThreadFloor === b.scoreThreadFloor &&
    a.prepGrowRamp === b.prepGrowRamp &&
    a.perHostThreads === b.perHostThreads
  )
}

function variantFor(key: keyof BenchFlags): Variant {
  return {
    id: key,
    label: FIX_SHORT[key],
    color: FIX_COLORS[key],
    rank: 1,
    flags: { ...NO_FIXES, [key]: true },
  }
}

// ---------------------------------------------------------------------------------------------
// Form

function specFromForm(): ScenarioSpec {
  return {
    target: byId<HTMLSelectElement>("target").value,
    playerHackLevel: Math.max(1, Math.floor(ToolUi.numberOf("level"))),
    prep: byId<HTMLInputElement>("prep").checked,
  }
}

function numberField(id: string, fallback: number, minimum = 0): number {
  const value = ToolUi.numberOf(id)
  return Number.isFinite(value) ? Math.max(minimum, value) : fallback
}

function worldFromForm(): WorldConfig {
  const nodeRam = numberField("nodeRam", 512)
  const nodeCores = Math.max(1, Math.floor(numberField("nodeCores", 1, 1)))
  const nodeCount = Math.max(0, Math.floor(numberField("nodeCount", 6)))
  const purchased: SimNodeSpec[] = Array.from({ length: nodeCount }, (_, index) => ({
    hostname: `node${String(index).padStart(2, "0")}`,
    ram: nodeRam,
    cores: nodeCores,
  }))
  const delay = Math.floor(numberField("delay", DEFAULT_BATCH_OPTIONS.batchDelay))
  const seed = Math.max(1, Math.floor(numberField("seed", 20260101, 1)))
  const farm = byId<HTMLSelectElement>("farm").value as FarmMode
  const home: SimNodeSpec = {
    hostname: "home",
    ram: numberField("homeRam", 1024),
    cores: Math.max(1, Math.floor(numberField("homeCores", 8, 1))),
  }
  return {
    nodes: buildFarm(farm, home, purchased, seed, numberField("farmMinRam", 64)),
    homeReserveGb: numberField("reserve", DEFAULT_BATCH_OPTIONS.homeReserveGb),
    batchDelay: delay,
    options: { ...DEFAULT_BATCH_OPTIONS, batchDelay: delay },
    seed,
    farm,
  }
}

const FIX_INPUTS: Record<keyof BenchFlags, string> = {
  coreSizing: "fixCores",
  scoreThreadFloor: "fixFloor",
  prepGrowRamp: "fixPrepRamp",
  perHostThreads: "fixPerHost",
}

function selectedFlags(): BenchFlags {
  return {
    coreSizing: byId<HTMLInputElement>(FIX_INPUTS.coreSizing).checked,
    scoreThreadFloor: byId<HTMLInputElement>(FIX_INPUTS.scoreThreadFloor).checked,
    prepGrowRamp: byId<HTMLInputElement>(FIX_INPUTS.prepGrowRamp).checked,
    perHostThreads: byId<HTMLInputElement>(FIX_INPUTS.perHostThreads).checked,
  }
}

function setSelectedFlags(flags: BenchFlags): void {
  for (const spec of FLAG_SPECS) byId<HTMLInputElement>(FIX_INPUTS[spec.key]).checked = flags[spec.key]
}

/**
 * The prep ramp only changes the prep estimate, so it only exists in a prepped run: ticking it turns
 * Prep first on, and turning Prep first off drops it again. Either way every ticked fix has a
 * standalone row in the results table.
 */
function applyPrepPrerequisite(source: "prep" | "ramp"): void {
  const prep = byId<HTMLInputElement>("prep")
  const ramp = byId<HTMLInputElement>(FIX_INPUTS.prepGrowRamp)
  if (source === "ramp" && ramp.checked) prep.checked = true
  if (!prep.checked) ramp.checked = false
}

// ---------------------------------------------------------------------------------------------
// Charts

interface ChartOptions {
  /** Top of the y axis; the data's own maximum plus a margin when omitted. */
  top?: number
  /** Bottom of the y axis; the data's own minimum minus a margin when omitted. */
  bottom?: number
  /** Dashed line at the value the target is supposed to hold (moneyMax, minDifficulty). */
  reference?: number
  /** Narrowest y range to draw, so a target that never moves does not flatten into one gridline. */
  minSpan?: number
  format: (value: number) => string
}

const GRID = "rgba(255,255,255,0.08)"
const AXIS = "#888"
const REFERENCE = "rgba(255,255,255,0.3)"

/** Piecewise-constant lines: a server only moves when an operation lands. */
function drawChart(
  canvas: HTMLCanvasElement,
  results: TaggedResult[],
  pick: (sample: SimSample) => number,
  visible: Set<string>,
  options: ChartOptions
): void {
  const dpr = window.devicePixelRatio || 1
  const width = Math.max(240, Math.floor(canvas.clientWidth || 900))
  const height = Math.max(120, Math.floor(canvas.clientHeight || 200))
  const bufferWidth = Math.round(width * dpr)
  const bufferHeight = Math.round(height * dpr)
  if (canvas.width !== bufferWidth || canvas.height !== bufferHeight) {
    canvas.width = bufferWidth
    canvas.height = bufferHeight
  }
  const ctx = canvas.getContext("2d")
  if (!ctx) return
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, width, height)

  const drawn = results
    .filter((result) => visible.has(result.variantId) && result.samples.length > 1)
    .sort((a, b) => a.variantRank - b.variantRank)
  const padL = 68
  const padR = 12
  // The top tick sits on the top gridline (100% money, minDifficulty), so leave it room for its
  // label, and the same under the bottom tick.
  const padT = 22
  const padB = 24
  const plotW = width - padL - padR
  const plotH = height - padT - padB

  // HWGW batches wait out the whole weaken time and then land inside a few hundred ms, so the left
  // 99% of a full-cycle axis is flat. Start the axis at the first operation unless the changes are
  // spread across the cycle. The range and the axis start come from every variant, not just the
  // drawn ones, so switching a line off never rescales the charts under the reader's cursor.
  let maxT = 1
  let firstChange = Infinity
  let minValue = Infinity
  let maxValue = -Infinity
  for (const result of results) {
    if (result.samples.length < 2) continue
    const start = pick(result.samples[0]!)
    result.samples.forEach((sample, index) => {
      const value = pick(sample)
      maxT = Math.max(maxT, sample.t)
      minValue = Math.min(minValue, value)
      maxValue = Math.max(maxValue, value)
      if (index > 0 && value !== start) firstChange = Math.min(firstChange, sample.t)
    })
  }
  if (!Number.isFinite(minValue)) {
    minValue = options.bottom ?? 0
    maxValue = options.top ?? 1
  }
  const margin = Math.max((maxValue - minValue) * 0.12, 1e-9)
  const top = options.top ?? maxValue + margin
  const bottom = options.bottom ?? Math.max(0, minValue - margin)
  // A degenerate range draws every line on one gridline, so keep a floor under the span.
  const span = Math.max(top - bottom, options.minSpan ?? 1e-9)
  const plotTop = bottom + span
  // A late first change means the cycle was all waiting: start the axis where the action is.
  const from = firstChange > maxT * 0.5 ? firstChange : 0
  const spanT = Math.max(maxT - from, 1)
  const x = (t: number): number => padL + ((t - from) / spanT) * plotW
  // Keep a flat line 2px inside the plot: at the very edge half its stroke would be clipped and a
  // target holding minDifficulty would look like it had no line at all.
  const y = (value: number): number =>
    Math.min(padT + plotH - 2, Math.max(padT + 2, padT + plotH - ((value - bottom) / span) * plotH))

  ctx.font = "11px monospace"
  ctx.lineWidth = 1
  ctx.textAlign = "right"
  for (let i = 0; i <= 4; i++) {
    const value = bottom + (span * i) / 4
    const py = y(value)
    ctx.strokeStyle = GRID
    ctx.beginPath()
    ctx.moveTo(padL, py)
    ctx.lineTo(padL + plotW, py)
    ctx.stroke()
    ctx.fillStyle = AXIS
    ctx.fillText(options.format(value), padL - 6, py + 3)
  }

  ctx.textAlign = "center"
  for (let i = 0; i <= 4; i++) {
    const t = from + (spanT * i) / 4
    ctx.fillStyle = AXIS
    ctx.fillText(`${(t / 1000).toFixed(2)}s`, x(t) + (i === 0 ? 16 : i === 4 ? -16 : 0), height - 6)
  }

  // A series starts before the axis does (the cycle's flat wait), so clip to the plot: without it the
  // preamble paints over the y-axis labels and the last pixel or two spill past the right edge.
  ctx.save()
  ctx.beginPath()
  ctx.rect(padL, padT, plotW, plotH)
  ctx.clip()

  if (options.reference !== undefined && options.reference >= bottom && options.reference <= plotTop) {
    ctx.strokeStyle = REFERENCE
    ctx.setLineDash([3, 3])
    ctx.beginPath()
    ctx.moveTo(padL, y(options.reference))
    ctx.lineTo(padL + plotW, y(options.reference))
    ctx.stroke()
    ctx.setLineDash([])
  }

  // A dark 4px casing under a 2px colour stroke keeps overlapping lines readable.
  for (const pass of [4, 2]) {
    for (const result of drawn) {
      ctx.beginPath()
      result.samples.forEach((sample, index) => {
        const px = x(sample.t)
        const py = y(pick(sample))
        const previous = result.samples[index - 1]
        if (!previous) ctx.moveTo(px, py)
        else {
          ctx.lineTo(px, y(pick(previous)))
          ctx.lineTo(px, py)
        }
      })
      ctx.strokeStyle = pass === 4 ? "rgba(0,0,0,0.75)" : result.variantColor
      ctx.lineWidth = pass
      ctx.stroke()
    }
  }
  ctx.restore()
}

// ---------------------------------------------------------------------------------------------
// Rendering

const seconds = (ms: number): string => `${(ms / 1000).toFixed(3)}s`
const signed = (value: number, digits = 3): string => `${value >= 0 ? "+" : ""}${value.toFixed(digits)}`
const checkCount = (result: ScenarioResult): number =>
  [...pipelineChecks(result), ...modelChecks(result)].filter((check) => !check.ok).length

interface View {
  results: TaggedResult[]
  current: TaggedResult
  visible: Set<string>
}

function drawCharts(view: View): void {
  drawChart(
    byId<HTMLCanvasElement>("moneyChart"),
    view.results,
    (sample) => sample.money / Math.max(view.current.moneyMax, 1),
    view.visible,
    {
      top: 1,
      reference: 1,
      minSpan: 0.02,
      format: (value) => `${(value * 100).toFixed(1)}%`,
    }
  )
  drawChart(byId<HTMLCanvasElement>("securityChart"), view.results, (sample) => sample.security, view.visible, {
    bottom: view.current.minDifficulty,
    reference: view.current.minDifficulty,
    minSpan: 0.2,
    format: (value) => value.toFixed(2),
  })
}

/**
 * One table under both charts: the swatch sits inside the variant cell, so the colour is never
 * separated from its name by a stretched column, and a row switches that variant's line in both
 * charts at once. `use` loads the combination into the checkboxes.
 */
function renderTable(view: View): void {
  const table = byId<HTMLTableElement>("variantTable")
  const body = table.tBodies[0] ?? table.createTBody()
  body.innerHTML = ""
  for (const result of view.results) {
    const row = body.insertRow()
    row.className = "pickable"
    row.classList.toggle("off", !view.visible.has(result.variantId))
    if (result.variantId === view.current.variantId) row.classList.add("current")
    row.title = "Click to hide or show this variant in both charts"
    const name = row.insertCell()
    const swatch = document.createElement("i")
    swatch.className = "swatch"
    swatch.style.background = result.variantColor
    name.append(swatch, result.variantLabel)
    const cells = [
      `${(result.threshold * 100).toFixed(2)}%`,
      `${result.hackThreads}/${result.wkn1Threads}/${result.growThreads}/${result.wkn2Threads}`,
      `${result.completeBatches}/${result.batches}`,
      `${(result.predictedCycleTime / 1000).toFixed(2)} -> ${(result.actualCycleTime / 1000).toFixed(2)}s`,
      `${ToolUi.format.number(result.predictedCycleMoney)} -> ${ToolUi.format.number(result.actualCycleMoney)}`,
      ToolUi.format.pct(result.endMoney / Math.max(result.moneyMax, 1), 2),
      signed(result.endSecurity - result.minDifficulty, 4),
      `${result.stats.hackSuccesses}/${result.stats.hacks}`,
      result.prep
        ? `${(result.prep.predictedTime / 1000).toFixed(1)} -> ${(result.prep.actualTime / 1000).toFixed(1)}s`
        : "-",
      String(checkCount(result)),
    ]
    cells.forEach((text, index) => {
      const cell = row.insertCell()
      cell.textContent = text
      if (index === cells.length - 1 && checkCount(result) > 0) cell.className = "neg"
    })
    const use = document.createElement("button")
    use.textContent = "use"
    use.title = "Load this combination into the fixes and run it"
    use.addEventListener("click", (event) => {
      event.stopPropagation()
      setSelectedFlags(result.flags)
      visible.clear()
      persist.save()
      void run()
    })
    row.insertCell().append(use)
    row.addEventListener("click", () => toggleSeries(view, result.variantId))
  }
}

/** The last visible line always stays, so a click can never leave both charts blank. */
function toggleSeries(view: View, variantId: string): void {
  if (!view.visible.has(variantId)) view.visible.add(variantId)
  else if (view.visible.size > 1) view.visible.delete(variantId)
  renderTable(view)
  drawCharts(view)
}

function render(view: View): void {
  lastView = view
  const { current } = view
  ToolUi.setCards("cards", [
    { k: "variant", v: flagsShort(current.flags) },
    { k: "cycle pred -> sim", v: `${seconds(current.predictedCycleTime)} -> ${seconds(current.actualCycleTime)}` },
    {
      k: "income pred -> sim",
      v: `${ToolUi.format.number(current.predictedCycleMoney)} -> ${ToolUi.format.number(current.actualCycleMoney)}`,
      tone: current.actualCycleMoney >= current.predictedCycleMoney * 0.95 ? "pos" : "neg",
    },
    { k: "end money", v: ToolUi.format.pct(current.endMoney / Math.max(current.moneyMax, 1), 2) },
    { k: "end security", v: `${current.endSecurity.toFixed(3)} / min ${current.minDifficulty}` },
    {
      k: "checks",
      v: checkCount(current) === 0 ? "all held" : `${checkCount(current)} deviation(s)`,
      tone: checkCount(current) === 0 ? "pos" : "neg",
    },
    ...(current.prep
      ? [
          {
            k: "prep pred -> sim",
            v: `${seconds(current.prep.predictedTime)} -> ${seconds(current.prep.actualTime)}`,
            tone: Math.abs(current.prep.actualTime - current.prep.predictedTime) < 1000 ? "pos" : "neg",
          },
        ]
      : []),
  ])
  // Unhide before drawing: a hidden canvas reports a 0 width, and the chart would size itself to
  // its fallback and then be stretched by CSS.
  byId("results").classList.remove("hidden")
  drawCharts(view)
  renderTable(view)
}

// ---------------------------------------------------------------------------------------------
// Running

let pool: ReturnType<typeof ToolUi.poolFrom> = null
let running = false
let pendingRun = false
let lastView: View | null = null
const visible = new Set<string>()
let persist: ReturnType<typeof ToolUi.persist>
let workerFactory: (() => Worker) | null = null

/** Baseline, everything, each checked fix on its own, and the exact selection when it is new. */
function variantsForSelection(selected: BenchFlags, prep: boolean): Variant[] {
  const wanted: Variant[] = [NONE, ALL]
  for (const spec of FLAG_SPECS) {
    if (!selected[spec.key]) continue
    // The prep ramp only exists when the target is prepared in the same run.
    if (spec.key === "prepGrowRamp" && !prep) continue
    wanted.push(variantFor(spec.key))
  }
  wanted.push({
    id: "selection",
    label: `selected: ${flagsShort(selected)}`,
    color: SELECTION_COLOR,
    rank: 2,
    flags: selected,
  })
  return wanted.filter((variant, index) => wanted.findIndex((other) => sameFlags(other.flags, variant.flags)) === index)
}

async function runJobs(
  jobs: BatchSimJob[],
  onProgress: (done: number, total: number) => void
): Promise<ScenarioResult[]> {
  if (pool && workerFactory) return pool.map<ScenarioResult>(jobs, onProgress)
  const results: ScenarioResult[] = []
  for (const job of jobs) {
    results.push(await runScenario(job.spec, job.world, job.flags))
    onProgress(results.length, jobs.length)
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  return results
}

async function run(): Promise<void> {
  // A control changed while the previous run was still going: run again with the new settings
  // instead of dropping the change.
  if (running) {
    pendingRun = true
    return
  }
  if (!workerFactory) return
  running = true
  const status = byId("status")
  ToolUi.setStatus(status, "running", "running")
  try {
    const spec = specFromForm()
    const world = worldFromForm()
    const selected = selectedFlags()
    const variants = variantsForSelection(selected, Boolean(spec.prep))
    const jobs: BatchSimJob[] = variants.map((variant) => ({ spec, world, flags: variant.flags }))

    pool ??= ToolUi.poolFrom(workerFactory, Math.min(variants.length, ToolUi.coreCount()))
    const results = await runJobs(jobs, (done, total) =>
      ToolUi.setStatus(status, `running ${done}/${total}`, "running")
    )
    const tagged: TaggedResult[] = results.map((result, index) => {
      const variant = variants[index]!
      return {
        ...result,
        variantId: variant.id,
        variantLabel: variant.label,
        variantColor: variant.color,
        variantRank: variant.rank,
      }
    })
    // Keep the reader's hidden lines across runs, but drop variants this run did not produce and
    // never start with everything switched off.
    const ids = new Set(tagged.map((result) => result.variantId))
    for (const id of [...visible]) if (!ids.has(id)) visible.delete(id)
    if (visible.size === 0) for (const result of tagged) visible.add(result.variantId)
    const current = tagged.find((result) => sameFlags(result.flags, selected)) ?? tagged[0]!
    render({ results: tagged, current, visible })
    const failures = tagged.filter((result) => checkCount(result) > 0).length
    ToolUi.setStatus(
      status,
      failures === 0
        ? `${tagged.length} variants, every prediction held`
        : `${failures} of ${tagged.length} variants deviate`,
      failures === 0 ? "finished" : "error"
    )
  } catch (error) {
    ToolUi.setStatus(status, String((error as Error)?.message ?? error), "error")
  } finally {
    running = false
    if (pendingRun) {
      pendingRun = false
      void run()
    }
  }
}

export function initBatchSimViz(createWorker: () => Worker): void {
  workerFactory = createWorker
  const target = byId<HTMLSelectElement>("target")
  for (const hostname of Object.keys(SERVER_SPECS)) {
    const option = document.createElement("option")
    option.value = hostname
    option.textContent = hostname
    target.append(option)
  }
  const level = byId<HTMLInputElement>("level")
  const applyDefaultLevel = () => {
    level.placeholder = String(DEFAULT_LEVELS[target.value] ?? 200)
  }

  persist = ToolUi.persist("toolui.batchSim.v1")
  persist.restore()
  applyPrepPrerequisite("prep")
  applyDefaultLevel()

  byId("runBtn").addEventListener("click", () => {
    persist.save()
    void run()
  })
  byId("resetBtn").addEventListener("click", () => {
    persist.clear()
    setSelectedFlags(NO_FIXES)
    visible.clear()
    void run()
  })
  for (const spec of FLAG_SPECS) {
    byId<HTMLInputElement>(FIX_INPUTS[spec.key]).addEventListener("change", () => {
      if (spec.key === "prepGrowRamp") applyPrepPrerequisite("ramp")
      visible.clear()
      void run()
    })
  }
  byId("prep").addEventListener("change", () => {
    applyPrepPrerequisite("prep")
    visible.clear()
    void run()
  })
  byId("target").addEventListener("change", () => {
    applyDefaultLevel()
    visible.clear()
    void run()
  })
  byId("farm").addEventListener("change", () => {
    visible.clear()
    void run()
  })
  byId("farmMinRam").addEventListener("change", () => {
    visible.clear()
    void run()
  })
  window.addEventListener("resize", () => {
    if (lastView) drawCharts(lastView)
  })

  void run()
}

/** The CLI's default hack level per target, used as the level field's placeholder. */
const DEFAULT_LEVELS: Record<string, number> = {
  n00dles: 50,
  "sigma-cosmetics": 100,
  joesguns: 200,
  "hong-fang-tea": 300,
  "harakiri-sushi": 400,
  "nectar-net": 200,
  "max-hardware": 500,
  phantasy: 600,
  "silver-helix": 1000,
}
