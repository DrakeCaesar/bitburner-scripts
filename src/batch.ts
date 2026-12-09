import { NS } from "@ns"
import { copyRequiredScripts, killOtherInstances, prepareServerMultiNode } from "./libraries/batchCalculations.js"
import {
  calculateBatchThreads,
  calculateBatchTimings,
  planBatches,
  predictCycleTime,
  executeBatches,
  getBatchHackingScripts,
} from "./libraries/batchExecution.js"
import {
  buildProfitabilityTableConfig,
  buildThresholdComparisonTableConfig,
  findBestTarget,
} from "./libraries/findBestTarget.js"
import { sumBatchWorkerRam, getEffectiveMaxRam, getThreadMathCores } from "./libraries/ramUtils.js"
import { DEFAULT_BATCH_OPTIONS, type BatchOptions } from "./libraries/batchOptions.js"
import type { ReactTableConfig } from "./libraries/scriptLogUiLayout.js"
import {
  col,
  createTabbedTailLog,
  openTailLog,
  renderTabbedTailLog,
  sleepUntilTabLayoutRefresh,
  type TabDefinition,
} from "./libraries/scriptLogUiLayout.js"
import {
  getNodesForBatching,
  killAllHackingScriptsOnNodes,
  killHackingScriptsForTarget,
  parseBatchArgs,
} from "./libraries/serverManagement.js"
import { formatGameTimeMs } from "./libraries/format.js"
import {
  InfluenceScheduler,
  influenceCandidates,
  readStockInfluence,
  type InfluenceCandidate,
} from "./libraries/stock/influenceSchedule.js"
import { runStockLanes, type StockLaneView } from "./libraries/stockLanes.js"

const BATCH_TABS: TabDefinition[] = [
  { id: "setup", label: "Setup" },
  { id: "targets", label: "Targets" },
  { id: "thresholds", label: "Thresholds" },
  { id: "prep", label: "Prep" },
  { id: "batch", label: "Batch" },
  { id: "results", label: "Results" },
]

/** While a batch cycle runs, exec shareRam on leftover worker RAM each second until the last op finishes. */
const SHARE_LEFTOVER_RAM_WHILE_BATCHING = false

/** Batch algorithm options — edit here or override fields for benchmark runs. */
const options: BatchOptions = DEFAULT_BATCH_OPTIONS

/**
 * Share of a hack's steal that reaches the player (`ScriptHackMoneyGain`): 1 everywhere but
 * BitNode-8, which pays 0 — the target still loses the money. `getBitNodeMultipliers` throws without
 * Source-File 5, and every other BitNode is 1x, so that is the fallback.
 */
function readHackGainMultiplier(ns: NS): number {
  try {
    return ns.getBitNodeMultipliers().ScriptHackMoneyGain
  } catch {
    return 1
  }
}

export async function main(ns: NS) {
  const batchOptions = parseBatchArgs(ns.args)
  const playerHackLevel = batchOptions.playerHackLevel
  const debug = batchOptions.debug

  openTailLog(ns, debug ? "Batch (debug)" : "Batch")

  const tabbedLog = createTabbedTailLog(BATCH_TABS)
  const renderLog = () => renderTabbedTailLog(ns, tabbedLog)
  const whileAsleep = (ms: number) => sleepUntilTabLayoutRefresh(ns, tabbedLog, ms).then(() => undefined)
  const fmtTime = (ms: number) => formatGameTimeMs(ms, (m) => ns.format.time(m))
  // A hack takes `steal` off the server but pays the player `steal x ScriptHackMoneyGain`
  // (`helpers.hack` in the game's NetscriptHelpers). BitNode-8 sets it to 0: the batches drain and
  // regrow the target while earning no money at all. Reading it needs Source-File 5, so anyone
  // without it keeps the 1x assumption every BitNode but 8 satisfies.
  const hackGainMult = readHackGainMultiplier(ns)

  // Append only during prep sim — re-render at phase boundaries so React tab clicks are not reset every line
  const prepLogOptions = {
    logMessage: (message: string) => {
      tabbedLog.tab("prep").text(message)
    },
    logTable: (config: ReactTableConfig) => {
      tabbedLog.tab("prep").table(config)
    },
  }

  const logBatch = (message: string) => {
    tabbedLog.tab("batch").text(message)
  }

  await killOtherInstances(ns)

  // Stock influence: where hacking pays nothing (BitNode 8) the batches are only worth what they do
  // to stock forecasts, so the target is whichever company server the trader's plan needs next.
  const stockMode =
    batchOptions.stockInfluence === "on" || (batchOptions.stockInfluence === "auto" && hackGainMult === 0)
  const influenceScheduler = new InfluenceScheduler()
  const STOCK_STATES = { pinned: "pinned", pinning: "pinning", waiting: "next", "too slow": "too slow" }

  if (stockMode && batchOptions.stockSchedule === "lanes") {
    tabbedLog.clearPanelsExcept([])
    killAllHackingScriptsOnNodes(ns, getNodesForBatching(ns, batchOptions))
    await runStockLanes(ns, {
      nodes: () => getNodesForBatching(ns, batchOptions),
      setUpNode: (host) => copyRequiredScripts(ns, host, debug),
      hackLevelCap: playerHackLevel,
      options,
      sleep: whileAsleep,
      show: async (view) => {
        showStockLanes(ns, tabbedLog, view, fmtTime)
        await tabbedLog.refreshLayoutIfPending(ns)
        await renderLog()
      },
    })
  }

  while (true) {
    await tabbedLog.refreshLayoutIfPending(ns)
    tabbedLog.clearPanelsExcept(["results", "batch"])

    if (debug) {
      tabbedLog
        .tab("setup")
        .text("Debug: single cycle, hackDebug/growDebug/weakenDebug scripts, prep iteration compare, timing logs")
    }

    await renderLog()

    const nodes = getNodesForBatching(ns, batchOptions)

    if (nodes.length === 0) {
      tabbedLog.tab("setup").text("ERROR: No nodes with root access found")
      await renderLog()
      await sleepUntilTabLayoutRefresh(ns, tabbedLog, 1000)
      if (debug) break
      continue
    }

    for (const node of nodes) {
      if (SHARE_LEFTOVER_RAM_WHILE_BATCHING) {
        ns.scriptKill("libraries/shareRam.js", node)
      }
      await copyRequiredScripts(ns, node, debug)
    }

    const batchDelay = options.batchDelay
    const ramThreshold = options.ramThreshold
    const nodeRamLimit = Math.min(...nodes.map((node) => getEffectiveMaxRam(ns, node, options.homeReserveGb)))

    const myCores = getThreadMathCores(ns, nodes)
    killAllHackingScriptsOnNodes(ns, nodes)
    let target = await findBestTarget(
      ns,
      sumBatchWorkerRam(ns, nodes, options.homeReserveGb),
      nodeRamLimit,
      myCores,
      batchDelay,
      nodes,
      playerHackLevel,
      10,
      undefined,
      options
    )

    // Stock mode: the same analysis says how many forecast nudges a cycle on each company server
    // delivers, and the scheduler picks the one the trader's plan needs most.
    const influenceRequest = stockMode ? readStockInfluence(ns) : null
    let influenceTarget: InfluenceCandidate | null = null
    let influenceList: InfluenceCandidate[] = []
    if (influenceRequest) {
      const analysisPlayer = ns.getPlayer()
      influenceList = influenceCandidates(influenceRequest, target.servers, (host) => {
        const prepped = ns.getServer(host)
        prepped.hackDifficulty = prepped.minDifficulty
        return ns.formulas.hacking.hackChance(prepped, analysisPlayer)
      })
      const nowSeconds = Date.now() / 1000
      influenceTarget = influenceScheduler.pick(influenceList, nowSeconds, influenceRequest)
      const flipIn = influenceRequest.flipAt !== undefined ? influenceRequest.flipAt - nowSeconds : -1
      if (!influenceTarget && influenceList.length > 0 && flipIn > 0 && flipIn < 60) {
        // Every cycle would land after the next market flip: wait for the trader's new directions.
        tabbedLog
          .tab("targets")
          .text(`Stock influence: waiting ${flipIn.toFixed(0)}s for the market flip before the next cycle`)
        await renderLog()
        await sleepUntilTabLayoutRefresh(ns, tabbedLog, (flipIn + 1) * 1000)
        continue
      }
      if (influenceTarget) {
        target = {
          ...target,
          serverName: influenceTarget.host,
          hackThreshold: influenceTarget.hackThreshold,
          thresholdComparison: target.thresholdByServer.get(influenceTarget.host) ?? [],
        }
      }
    }
    killHackingScriptsForTarget(ns, nodes, target.serverName)
    const totalMaxRam = sumBatchWorkerRam(ns, nodes, options.homeReserveGb)
    const player = ns.getPlayer()

    const workerModeLabel =
      batchOptions.workers === "auto"
        ? batchOptions.excludeHacknet
          ? "auto (no hacknet)"
          : "auto"
        : batchOptions.excludeHacknet
          ? `${batchOptions.workers} (no hacknet)`
          : batchOptions.workers

    tabbedLog.tab("targets").keyValueTable({
      title: "Batch Nodes",
      rows: [
        { label: "Workers", value: workerModeLabel },
        { label: "Worker Nodes", value: nodes.length.toString() },
        { label: "Total RAM", value: ns.format.ram(totalMaxRam) },
        { label: "Min Node RAM", value: ns.format.ram(nodeRamLimit) },
        ...(playerHackLevel != null ? [{ label: "Hack Level Cap", value: String(playerHackLevel) }] : []),
      ],
    })
    if (stockMode) {
      const statuses = influenceScheduler.status(influenceList)
      tabbedLog.tab("targets").table({
        title: influenceRequest
          ? `Stock influence${influenceTarget ? ` — this cycle: ${influenceTarget.host} (${influenceTarget.side})` : " — no company server worth batching, using the best target"}`
          : "Stock influence — no plan on the port (is stockTrader.js running?), using the best target",
        columns: [
          col("Server", "left"),
          col("Stock", "left"),
          col("Push", "left"),
          col("Nudges/update", "right"),
          col("Delivered", "right"),
          col("State", "left"),
        ],
        rows: statuses.map((row) => [
          row.host,
          row.symbol,
          row.side === "long" ? "up (grow)" : "down (hack)",
          (row.eventsPerSecond * 6).toFixed(3),
          row.delivered.toFixed(0),
          STOCK_STATES[row.state],
        ]),
        selectedRowIndex: influenceTarget ? statuses.findIndex((row) => row.host === influenceTarget.host) : undefined,
      })
    }
    tabbedLog.tab("targets").table({
      ...buildProfitabilityTableConfig(ns, target.servers),
      // The table lists the servers by money; a stock target may sit below the rows it shows.
      selectedRowIndex: influenceTarget ? target.servers.findIndex((row) => row.serverName === target.serverName) : 0,
    })
    tabbedLog
      .tab("thresholds")
      .reset()
      .table(
        buildThresholdComparisonTableConfig(ns, target.serverName, target.thresholdComparison, target.hackThreshold)
      )
    await renderLog()

    const server = ns.getServer(target.serverName)
    server.hackDifficulty = server.minDifficulty
    server.moneyAvailable = server.moneyMax

    const calcStartTime = Date.now()
    const prepEstimate = await prepareServerMultiNode(ns, nodes, target.serverName, {
      dryRun: true,
      showVerbose: debug,
      options,
      ...prepLogOptions,
    })
    const calcEndTime = Date.now()
    const calcDuration = calcEndTime - calcStartTime

    if (debug) {
      tabbedLog.tab("prep").text(`Prep calculation took: ${calcDuration}ms`)
    }

    if (prepEstimate.totalTime > 0) {
      tabbedLog
        .tab("prep")
        .text(`Preparing ${target.serverName}... (estimated time: ${ns.format.time(prepEstimate.totalTime)})`)
    } else {
      tabbedLog.tab("prep").text(`${target.serverName} is already prepared!`)
    }
    await renderLog()

    const prepStartTime = Date.now()
    await prepareServerMultiNode(ns, nodes, target.serverName, {
      dryRun: false,
      predictedIterations: prepEstimate.iterationDetails,
      debug,
      options,
      ...prepLogOptions,
    })
    const prepEndTime = Date.now()
    const actualPrepTime = prepEndTime - prepStartTime

    const timeDiff = actualPrepTime - prepEstimate.totalTime
    const percentDiff = prepEstimate.totalTime > 0 ? ((timeDiff / prepEstimate.totalTime) * 100).toFixed(1) : "0.0"
    if (debug) {
      tabbedLog
        .tab("prep")
        .text(
          `=== TOTAL PREP TIME ===\n` +
            `Estimated: ${ns.format.time(prepEstimate.totalTime)}\n` +
            `Actual: ${ns.format.time(actualPrepTime)}\n` +
            `Difference: ${Math.abs(timeDiff).toFixed(0)}ms (${percentDiff}%)`
        )
    }
    await renderLog()

    const batchConfigStartTime = Date.now()
    const batchConfig = {
      target: target.serverName,
      server,
      player,
      hackThreshold: target.hackThreshold,
      batchDelay,
      myCores,
      nodes,
      totalMaxRam,
      ramThreshold,
      nodeRamLimit,
      options,
      logMessage: logBatch,
      debug,
      shareLeftoverRamWhileBatching: SHARE_LEFTOVER_RAM_WHILE_BATCHING,
      whileAsleep,
      usePorts: !batchOptions.disablePorts,
    }

    const hackingScripts = getBatchHackingScripts(debug)
    const threads = calculateBatchThreads(ns, batchConfig)
    const timings = calculateBatchTimings(ns, server, player, batchDelay, options.batchStrategy)
    // Ask the packer how many batches actually fit instead of dividing the RAM by a batch: the ratio
    // assumes reference-core op sizes, and per-host sizing plus node fragmentation both undercut it.
    const plan = await planBatches(ns, batchConfig, threads, timings)
    const batches = plan.completeBatches
    const batchConfigEndTime = Date.now()
    const batchConfigDuration = batchConfigEndTime - batchConfigStartTime
    const prepToBatchGap = batchConfigStartTime - prepEndTime

    const predictedBatchCycleTime = predictCycleTime(timings, batches)
    const targetMaxMoney = ns.getServerMaxMoney(target.serverName)
    // A hack lands with `hackChance` — `skillChance x (100 - minDifficulty)/100`, below 1 even on a
    // prepped target — so a cycle earns that share of what its threads could take. The target's
    // difficulty is already the floor here, which is where the hacks land.
    const hackChance = ns.formulas.hacking.hackChance(server, player)
    // Money per cycle is the placed batches' own steals (each batch's hack threads floor differently
    // as the predicted XP grows), priced at the chance the hacks land and at the BitNode's share: the
    // average cycle, not the best one. The per-batch figure is their average.
    const totalMoneyPerCycle = plan.predictedHackIncome * hackChance * hackGainMult
    const moneyPerBatch = batches > 0 ? totalMoneyPerCycle / batches : 0
    const moneyPerSecond = predictedBatchCycleTime > 0 ? (totalMoneyPerCycle / predictedBatchCycleTime) * 1000 : 0

    const configRows: Array<{ label: string; value: string }> = [
      { label: "Target Server", value: target.serverName },
      { label: "Batch Shape", value: options.batchStrategy === "hgw" ? "HGW" : "HWGW" },
      { label: "Hack Threshold", value: `${(threads.actualThreshold * 100).toFixed(2)}%` },
    ]
    if (threads.actualThreshold !== target.hackThreshold) {
      configRows.push({
        label: "Original Threshold",
        value: `${(target.hackThreshold * 100).toFixed(2)}% (adjusted to fit)`,
      })
    }
    configRows.push(
      { label: "Max Money", value: ns.format.number(targetMaxMoney) },
      { label: "Money/Batch", value: ns.format.number(moneyPerBatch) },
      { label: "Money/Cycle", value: ns.format.number(totalMoneyPerCycle) },
      { label: "Money/Second", value: `${ns.format.number(moneyPerSecond)}/s` },
      { label: "Hack Chance", value: `${(hackChance * 100).toFixed(2)}% (money above is the average cycle)` },
      ...(hackGainMult !== 1
        ? [
            {
              label: "BitNode Hack $",
              value:
                hackGainMult === 0
                  ? "0x — hacks drain the target but earn nothing here (BN8); batches only give XP"
                  : `${(hackGainMult * 100).toFixed(0)}% of the steal reaches you`,
            },
          ]
        : []),
      { label: "Parallel Batches", value: batches.toString() },
      { label: "Total Nodes", value: nodes.length.toString() },
      { label: "Total RAM", value: ns.format.ram(totalMaxRam) }
    )

    const hackRow: [string, string, string] = [
      "Hack Threads",
      threads.hackThreads.toString(),
      ns.format.ram(ns.getScriptRam(hackingScripts.hack) * threads.hackThreads),
    ]
    const growRow: [string, string, string] = [
      "Grow Threads",
      threads.growThreads.toString(),
      ns.format.ram(ns.getScriptRam(hackingScripts.grow) * threads.growThreads),
    ]
    const weakenRows: Array<[string, string, string]> =
      options.batchStrategy === "hgw"
        ? [
            [
              "Weaken Threads",
              threads.wknThreads.toString(),
              ns.format.ram(ns.getScriptRam(hackingScripts.weaken) * threads.wknThreads),
            ],
          ]
        : [
            [
              "Weaken 1 Threads",
              threads.wkn1Threads.toString(),
              ns.format.ram(ns.getScriptRam(hackingScripts.weaken) * threads.wkn1Threads),
            ],
            [
              "Weaken 2 Threads",
              threads.wkn2Threads.toString(),
              ns.format.ram(ns.getScriptRam(hackingScripts.weaken) * threads.wkn2Threads),
            ],
          ]
    // HWGW reads hack, weaken1, grow, weaken2 in landing order; HGW has no leading weaken, so the
    // single one sits after the grow.
    const threadRows =
      options.batchStrategy === "hgw"
        ? [hackRow, growRow, ...weakenRows]
        : [hackRow, weakenRows[0]!, growRow, weakenRows[1]!]

    tabbedLog
      .tab("batch")
      .reset()
      .keyValueTable({
        title: debug ? "Batch Configuration (debug scripts)" : "Batch Configuration",
        rows: configRows,
        separatorAfter: [configRows.findIndex((row) => row.label === "Money/Second")],
      })
    tabbedLog.tab("batch").threeColumnTable({
      title: "Thread Distribution & Timing",
      headers: ["Operation", "Threads", "RAM"],
      rows: [
        ...threadRows,
        ["Total Batch RAM", "", ns.format.ram(threads.totalBatchRam)],
        ["Weaken Time", fmtTime(timings.weakenTime), ""],
        [
          "Batch Delay",
          fmtTime(timings.effectiveBatchDelay),
          timings.effectiveBatchDelay !== batchDelay ? "(adjusted)" : "",
        ],
        ["Batch Interval", fmtTime(timings.effectiveBatchDelay * timings.operationsPerBatch), ""],
        ["Cycle Time", fmtTime(predictedBatchCycleTime), ""],
      ],
      separatorAfter: [4],
      align: ["left", "right", "right"],
    })

    if (debug) {
      tabbedLog
        .tab("batch")
        .text(
          `[Timing Debug]\n` +
            `  Prep calculation: ${calcDuration}ms\n` +
            `  Prep execution: ${ns.format.time(actualPrepTime)}\n` +
            `  Prep->Batch gap: ${prepToBatchGap}ms\n` +
            `  Batch config: ${batchConfigDuration}ms`
        )
    }

    const minSecurity = ns.getServerMinSecurityLevel(target.serverName)
    const currentSecurity = ns.getServerSecurityLevel(target.serverName)
    const securityDiff = currentSecurity - minSecurity
    if (securityDiff > 0) {
      tabbedLog.tab("batch").text(`WARNING: ${target.serverName} security above minimum by ${securityDiff.toFixed(2)}`)
    }

    await renderLog()

    const batchStartTime = Date.now()
    const { completeBatches, actualHackIncome, predictedHackIncome, hackReports, expectedHackReports } =
      await executeBatches(ns, batchConfig, threads, timings, batches)
    if (completeBatches == 0) {
      tabbedLog.tab("results").reset().text("ERROR: No batches were executed. Exiting.")
      await renderLog()
      await sleepUntilTabLayoutRefresh(ns, tabbedLog, 1000)
      if (debug) break
      continue
    }

    const batchEndTime = Date.now()
    const actualBatchCycleTime = batchEndTime - batchStartTime
    // Each batch nudges the forecast with probability (share of max money moved): the hack when the
    // push is down, the grow that restores it when the push is up. Either way a landed batch counts
    // its steal once, so the cycle's expected nudges are its expected steal over max money.
    const influenceEvents = targetMaxMoney > 0 ? (predictedHackIncome * hackChance) / targetMaxMoney : 0
    if (influenceTarget) influenceScheduler.recordCycle(influenceTarget.host, influenceEvents, batchEndTime / 1000)
    const actualCycleMoney = actualHackIncome

    const predictedCycleMoney = predictedHackIncome * hackChance * hackGainMult
    const showMoneyDelta = !batchOptions.disablePorts
    const moneyDelta = actualCycleMoney - predictedCycleMoney
    const moneyPercentDiff = predictedCycleMoney > 0 ? ((moneyDelta / predictedCycleMoney) * 100).toFixed(1) : "n/a"

    const predictedMoneyPerSecond =
      predictedBatchCycleTime > 0 ? (predictedCycleMoney / predictedBatchCycleTime) * 1000 : 0
    const actualMoneyPerSecond = actualBatchCycleTime > 0 ? (actualCycleMoney / actualBatchCycleTime) * 1000 : 0
    const moneyPerSecondDelta = actualMoneyPerSecond - predictedMoneyPerSecond
    const moneyPerSecondPercentDiff =
      predictedMoneyPerSecond > 0 ? ((moneyPerSecondDelta / predictedMoneyPerSecond) * 100).toFixed(1) : "n/a"

    const batchTimeDiff = actualBatchCycleTime - predictedBatchCycleTime
    const batchPercentDiff =
      predictedBatchCycleTime > 0 ? ((batchTimeDiff / predictedBatchCycleTime) * 100).toFixed(1) : "n/a"

    const finalSecurity = ns.getServerSecurityLevel(target.serverName)
    const currentMoney = ns.getServerMoneyAvailable(target.serverName)
    const maxMoney = ns.getServerMaxMoney(target.serverName)
    const moneyPercent = (currentMoney / maxMoney) * 100

    tabbedLog
      .tab("results")
      .reset()
      .keyValueTable({
        title: showMoneyDelta ? "Last Cycle — Predicted vs Actual" : "Last Cycle",
        rows: [
          { label: "Batches", value: `${completeBatches} / ${batches} planned` },
          ...(influenceTarget
            ? [
                {
                  label: "Stock nudges",
                  value: `${influenceEvents.toFixed(1)} expected on ${influenceTarget.symbol}, pushing ${influenceTarget.side === "long" ? "up" : "down"}`,
                },
              ]
            : []),
          { label: "Cycle time", value: `${fmtTime(predictedBatchCycleTime)} / ${fmtTime(actualBatchCycleTime)}` },
          {
            label: "Cycle time Δ",
            value: `${batchTimeDiff >= 0 ? "+" : ""}${fmtTime(Math.abs(batchTimeDiff))} (${batchPercentDiff}%)`,
          },
          ...(showMoneyDelta
            ? [
                {
                  label: "Hack $ / cycle",
                  value: `${ns.format.number(predictedCycleMoney)} / ${ns.format.number(actualCycleMoney)}`,
                },
                {
                  label: "Hack $ Δ",
                  value: `${moneyDelta >= 0 ? "+" : ""}${ns.format.number(moneyDelta)} (${moneyPercentDiff}%)`,
                },
                {
                  label: "$ / second",
                  value: `${ns.format.number(predictedMoneyPerSecond)}/s / ${ns.format.number(actualMoneyPerSecond)}/s`,
                },
                {
                  // 0 income with every report in means the game paid nothing (BitNode-8); 0 income
                  // with reports missing means hack.js never wrote. Different bugs, so both are shown.
                  // Compared against the steal, because the prediction is already multiplied by 0 there.
                  label: "Hack reports",
                  value:
                    hackReports === expectedHackReports && actualCycleMoney === 0 && predictedHackIncome > 0
                      ? `${hackReports} / ${expectedHackReports}, every one paid 0`
                      : `${hackReports} / ${expectedHackReports} on port 21`,
                },
                {
                  label: "$ / second Δ",
                  value: `${moneyPerSecondDelta >= 0 ? "+" : ""}${ns.format.number(moneyPerSecondDelta)}/s (${moneyPerSecondPercentDiff}%)`,
                },
              ]
            : [
                { label: "Hack $ / cycle (expected)", value: ns.format.number(predictedCycleMoney) },
                {
                  label: "$ / second (expected)",
                  value: `${ns.format.number(predictedMoneyPerSecond)}/s`,
                },
              ]),
        ],
        separatorAfter: showMoneyDelta ? [6 + (influenceTarget ? 1 : 0)] : [2 + (influenceTarget ? 1 : 0)],
      })
    tabbedLog.tab("results").keyValueTable({
      title: "Target State After Cycle",
      rows: [
        { label: "Status", value: "All batches completed" },
        {
          label: "Security",
          value: `${finalSecurity.toFixed(2)} / ${minSecurity.toFixed(2)} (+${(finalSecurity - minSecurity).toFixed(2)})`,
        },
        {
          label: "Server money",
          value: `${moneyPercent.toFixed(2)}% (${ns.format.number(currentMoney)} / ${ns.format.number(maxMoney)})`,
        },
      ],
    })

    if (debug && !batchOptions.disablePorts) {
      tabbedLog
        .tab("results")
        .text(`[Debug] Hack income from port (sum of ns.hack() per hack): ${ns.format.number(actualHackIncome)}\n`)
    }

    await renderLog()
    if (debug) break
  }
}

const LANE_STATES: Record<StockLaneView["rows"][number]["state"], string> = {
  batching: "batching",
  prepping: "prepping",
  "waiting for flip": "waits for flip",
  idle: "idle",
  "too slow": "too slow",
}

/** The lanes view: one row per company server, the ones with RAM first. */
function showStockLanes(
  ns: NS,
  tabbedLog: ReturnType<typeof createTabbedTailLog>,
  view: StockLaneView,
  fmtTime: (ms: number) => string
): void {
  const tab = tabbedLog.tab("targets").reset()
  tab.keyValueTable({
    title: "Stock influence — lanes",
    rows: [
      {
        label: "Trader plan",
        value: view.request ? "read from port 31" : "none on port 31 — is stockTrader.js running?",
      },
      { label: "Farm RAM", value: `${ns.format.ram(view.usedGb)} running of ${ns.format.ram(view.farmGb)}` },
      {
        label: "Next possible flip",
        value: view.flipIn !== undefined ? fmtTime(Math.max(0, view.flipIn) * 1000) : "unknown (needs 4S data)",
      },
      { label: "Cycles finished", value: `${view.cycles}, ${view.events.toFixed(0)} nudges expected` },
      ...(view.analysing
        ? [{ label: "Analysing", value: `${view.analysing.done} / ${view.analysing.total} company servers` }]
        : []),
    ],
  })
  if (view.rows.length === 0) return
  tab.table({
    title: "Lanes",
    columns: [
      col("Server", "left"),
      col("Stock", "left"),
      col("Push", "left"),
      col("Role", "left"),
      col("Lane RAM", "right"),
      col("Nudges/update", "right"),
      col("Delivered", "right"),
      col("Pinned", "left"),
      col("State", "left"),
      col("Lands in", "right"),
    ],
    rows: view.rows.map((row) => [
      row.host,
      row.symbol,
      row.side === "long" ? "up (grow)" : "down (hack)",
      row.role ?? "-",
      row.allocatedGb > 0 ? ns.format.ram(row.allocatedGb) : "-",
      row.eventsPerUpdate > 0 ? row.eventsPerUpdate.toFixed(2) : "-",
      row.delivered.toFixed(0),
      row.pinned ? "yes" : "",
      LANE_STATES[row.state],
      row.landsIn > 0 ? fmtTime(row.landsIn * 1000) : "",
    ]),
  })
}
