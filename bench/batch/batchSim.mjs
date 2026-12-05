/**
 * Batch simulator: runs the shipped batch pipeline (src/libraries/batchExecution.ts) against a
 * simulated server farm built from the game's formulas, and reports predicted vs simulated numbers.
 *
 * Run: pnpm run test:batch
 *      pnpm run test:batch -- --target joesguns --level 250 --prep
 *      pnpm run test:batch -- --node-ram 256 --node-count 4 --home-cores 1
 *      pnpm run test:batch -- --farm world        (nuked servers, random cores like the game)
 *      pnpm run test:batch -- --hwgw --ram-placement   (the old shape and sizing)
 *      pnpm run test:batch -- --verbose
 *      pnpm run test:batch -- --strict      (a prediction that does not hold fails the run)
 */
import {
  buildFarm,
  DEFAULT_SCENARIOS,
  DEFAULT_WORLD,
  SHIPPED_DEFAULTS,
  modelChecks,
  pipelineChecks,
  runScenario,
} from "./batchSimCore.mjs"

function parseArgs(argv) {
  const options = {
    scenarios: [...DEFAULT_SCENARIOS],
    world: { ...DEFAULT_WORLD },
    verbose: false,
    strict: false,
    flags: { ...SHIPPED_DEFAULTS },
    farm: "purchased",
    farmMinRam: 64,
  }
  for (let i = 2; i < argv.length; i++) {
    const next = argv[i + 1]
    if (argv[i] === "--target" && next) {
      const target = argv[++i]
      const known = DEFAULT_SCENARIOS.find((scenario) => scenario.target === target)
      options.scenarios = [{ target, playerHackLevel: known?.playerHackLevel ?? 500 }]
    } else if (argv[i] === "--level" && next) {
      const level = Number(argv[++i])
      options.scenarios = options.scenarios.map((scenario) => ({ ...scenario, playerHackLevel: level }))
    } else if (argv[i] === "--seed" && next) options.world.seed = Number(argv[++i])
    else if (argv[i] === "--farm" && next) options.farm = argv[++i]
    else if (argv[i] === "--farm-min-ram" && next) options.farmMinRam = Number(argv[++i])
    else if (argv[i] === "--home-ram" && next) options.world.nodes[0].ram = Number(argv[++i])
    else if (argv[i] === "--home-cores" && next) options.world.nodes[0].cores = Number(argv[++i])
    else if (argv[i] === "--node-ram" && next) {
      const ram = Number(argv[++i])
      for (const node of options.world.nodes.slice(1)) node.ram = ram
    } else if (argv[i] === "--node-cores" && next) {
      const cores = Number(argv[++i])
      for (const node of options.world.nodes.slice(1)) node.cores = cores
    } else if (argv[i] === "--node-count" && next) {
      const count = Number(argv[++i])
      const template = options.world.nodes[1] ?? { hostname: "node00", ram: 512, cores: 1 }
      options.world.nodes = [
        options.world.nodes[0],
        ...Array.from({ length: count }, (_, index) => ({
          ...template,
          hostname: `node${String(index).padStart(2, "0")}`,
        })),
      ]
    } else if (argv[i] === "--reserve" && next) options.world.homeReserveGb = Number(argv[++i])
    else if (argv[i] === "--delay" && next) options.world.batchDelay = Number(argv[++i])
    else if (argv[i] === "--prep") options.scenarios = options.scenarios.map((s) => ({ ...s, prep: true }))
    else if (argv[i] === "--per-host") options.flags.perHostThreads = true
    else if (argv[i] === "--hgw") options.flags.hgw = true
    else if (argv[i] === "--hwgw") options.flags.hgw = false
    else if (argv[i] === "--ram-placement") options.flags.perHostThreads = false
    else if (argv[i] === "--verbose") options.verbose = true
    else if (argv[i] === "--strict") options.strict = true
  }
  return options
}

const pad = (text, width, align = "left") =>
  align === "right" ? String(text).padStart(width) : String(text).padEnd(width)
const seconds = (ms) => `${(ms / 1000).toFixed(3)}s`
const signed = (value, digits = 3) => `${value >= 0 ? "+" : ""}${value.toFixed(digits)}`
const money = (value) => {
  const units = ["", "k", "m", "b", "t", "q"]
  let scaled = value
  let unit = 0
  while (Math.abs(scaled) >= 1000 && unit < units.length - 1) {
    scaled /= 1000
    unit++
  }
  return `${scaled.toFixed(Math.abs(scaled) >= 100 ? 1 : 2)}${units[unit]}`
}
const percent = (value, digits = 3) => `${(value * 100).toFixed(digits)}%`
const pct = (value, reference) => `${signed((value / Math.max(Math.abs(reference), 1)) * 100, 2)}%`

const options = parseArgs(process.argv)
const { world } = options
const homeNode = world.nodes[0]
world.nodes = buildFarm(options.farm, homeNode, world.nodes.slice(1), world.seed, options.farmMinRam)
world.farm = options.farm
const strategyLabel = `${options.flags.hgw ? "HGW" : "HWGW"} / ${options.flags.perHostThreads ? "per-host" : "RAM placement"}`
const workerCores = world.nodes.map((node) => node.cores)
const totalRam = world.nodes.reduce((sum, node) => sum + node.ram, 0)
const workerLabel =
  options.farm === "purchased"
    ? `home ${homeNode.ram}GB/${homeNode.cores}c` +
      (world.nodes.length > 1 ? ` + ${world.nodes.length - 1}x${world.nodes[1].ram}GB/${world.nodes[1].cores}c` : "")
    : `${world.nodes.length} hosts (home ${homeNode.ram}GB/${homeNode.cores}c, ${totalRam.toFixed(0)}GB total, ` +
      `cores ${Math.min(...workerCores)}..${Math.max(...workerCores)})`

console.log(
  `Batch simulator  seed=${world.seed}  farm=${options.farm}  workers=${workerLabel}  reserve=${world.homeReserveGb}GB  delay=${world.batchDelay}ms`
)
if (Math.min(...workerCores) !== Math.max(...workerCores)) {
  console.log(
    `note: worker cores differ (${workerCores.join(",")}); the thread math sizes for the weakest (${Math.min(...workerCores)} cores)` +
      (options.flags.perHostThreads ? ", and each op is then rescaled to its host" : ", so stronger hosts over-deliver")
  )
}
const onNewStrategy = options.flags.hgw || options.flags.perHostThreads
console.log(
  `strategy: ${strategyLabel}${onNewStrategy ? "  (--hwgw / --ram-placement switch back)" : "  (the old shape and sizing)"}`
)
console.log(
  `left = money-left threshold the batch search picked; threads are ${
    options.flags.hgw ? "hack/grow/weaken" : "hack/wkn1/grow/wkn2"
  }; values are predicted -> simulated; income is predicted x hackChance (what a cycle earns on average)`
)

let pipelineFailures = 0
let modelDeviations = 0
let scenarioErrors = 0
let firstResult

for (const spec of options.scenarios) {
  let result
  try {
    result = await runScenario(spec, world, options.flags)
    firstResult ??= result
  } catch (error) {
    scenarioErrors++
    console.log(`\n${pad(spec.target, 24)} lvl ${pad(spec.playerHackLevel, 5, "right")}  ! ${error.message}`)
    continue
  }

  const label = spec.prep ? `${spec.target} (prep)` : spec.target
  console.log("")
  const threadsLabel = result.flags.hgw
    ? `${result.hackThreads}/${result.growThreads}/${result.wknThreads}`
    : `${result.hackThreads}/${result.wkn1Threads}/${result.growThreads}/${result.wkn2Threads}`
  console.log(
    `${pad(label, 24)} lvl ${pad(spec.playerHackLevel, 5, "right")}` +
      `  left ${pad(percent(result.threshold, 2), 7, "right")}` +
      `  MAX ${pad(money(result.moneyMax), 8, "right")}` +
      `  threads ${threadsLabel}` +
      `  ram ${result.totalBatchRam.toFixed(0)}GB  batches ${result.completeBatches}/${result.batches}`
  )

  const cycleOverrun = result.actualCycleTime - result.predictedCycleTime
  console.log(
    `  cycle   ${pad(seconds(result.predictedCycleTime), 10, "right")} -> ${pad(seconds(result.actualCycleTime), 10, "right")}` +
      ` (${signed(cycleOverrun / 1000)}s)` +
      `   income ${pad(money(result.expectedCycleMoney), 9, "right")} -> ${pad(money(result.actualCycleMoney), 9, "right")}` +
      ` (${pct(result.actualCycleMoney - result.expectedCycleMoney, result.expectedCycleMoney)}, ${result.stats.hackSuccesses}/${result.stats.hacks} hacks landed, chance ${percent(
        result.hackChance,
        1
      )})`
  )
  console.log(
    `  target  ${pad(percent(result.endMoney / result.moneyMax, 3), 10, "right")} money` +
      `  sec ${signed(result.endSecurity - result.minDifficulty, 4)} over ${result.minDifficulty}` +
      `   threads cap the steal at ${money(result.achievableCycleMoney)} (${pct(
        result.achievableCycleMoney - result.predictedCycleMoney,
        result.predictedCycleMoney
      )} from the threshold)`
  )
  if (result.prep) {
    const prepDelta = result.prep.actualTime - result.prep.predictedTime
    console.log(
      `  prep    ${pad(seconds(result.prep.predictedTime), 10, "right")} -> ${pad(seconds(result.prep.actualTime), 10, "right")}` +
        ` (${signed(prepDelta / 1000)}s, ${result.prep.iterations} iterations)` +
        (result.prep.firstMismatch
          ? `   first drift at iteration ${result.prep.firstMismatch.iteration}: money ${money(result.prep.firstMismatch.moneyDiff)}, sec ${signed(result.prep.firstMismatch.secDiff)}`
          : "   no drift")
    )
  }
  if (options.verbose && result === firstResult) {
    const start = result.timeline[0]?.startAt ?? 0
    console.log("  timeline (finish order, seconds from the cycle start):")
    for (const op of result.timeline.slice(0, 16)) {
      console.log(
        `    ${pad(op.kind, 6)} ${pad(op.threads, 5, "right")}t on ${pad(op.host, 7)} at ${(
          (op.finishAt - start) /
          1000
        ).toFixed(3)}s`
      )
    }
  }

  for (const check of pipelineChecks(result)) {
    if (check.ok) continue
    pipelineFailures++
    console.log(`  ! ${check.label}: ${check.detail}`)
  }
  for (const check of modelChecks(result)) {
    if (check.ok) continue
    modelDeviations++
    console.log(`  ${options.strict ? "!" : "~"} ${check.label}: ${check.detail}`)
  }
}

console.log("")
if (scenarioErrors > 0) console.log(`${scenarioErrors} scenario(s) could not run`)
if (pipelineFailures > 0) {
  console.log(`${pipelineFailures} pipeline check(s) failed — the simulation and the batch code disagree`)
}
if (modelDeviations > 0) {
  console.log(
    `${modelDeviations} model deviation(s) — a prediction did not hold` +
      (options.strict ? "" : " (informational; pass --strict to fail on these)")
  )
}
if (scenarioErrors === 0 && pipelineFailures === 0 && modelDeviations === 0) console.log("every prediction held")
if (scenarioErrors > 0 || pipelineFailures > 0 || (options.strict && modelDeviations > 0)) process.exitCode = 1
