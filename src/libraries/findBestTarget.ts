import { NS } from "@ns"
import { prepareServerMultiNode } from "./batchCalculations.js"
import { DEFAULT_BATCH_OPTIONS, type BatchOptions } from "./batchOptions.js"
import { crawl } from "./crawl.js"
import { formatGameTimeMs } from "./format.js"
import { getAllNodes } from "./serverManagement.js"
import { buildTable } from "./tableBuilder.js"
import { col, W, type ReactTableConfig } from "./scriptLogUiLayout.js"
import { getEffectiveMaxRam } from "./ramUtils.js"
import { analyzeServerThresholds, type ThresholdComparisonRow } from "./thresholdSearch.js"

const DEFAULT_PROFITABILITY_TABLE_ROWS = 20

const PROFIT_WITH_PREP_COL = 4
const PROFIT_PREPPED_COL = 5

export function buildProfitabilityTableConfig(
  ns: NS,
  servers: ServerProfitability[],
  maxRows = DEFAULT_PROFITABILITY_TABLE_ROWS
): ReactTableConfig {
  const shown = servers.slice(0, maxRows)

  let bestWithPrep = -1
  let bestPrepped = -1
  let bestWithPrepServer = ""
  let bestPreppedServer = ""
  for (const server of shown) {
    if (server.moneyPerSecond > bestWithPrep) {
      bestWithPrep = server.moneyPerSecond
      bestWithPrepServer = server.serverName
    }
    if (server.moneyPerSecondPrepped > bestPrepped) {
      bestPrepped = server.moneyPerSecondPrepped
      bestPreppedServer = server.serverName
    }
  }

  const highlightCells = new Set<string>()
  const activeHeaderColumns = new Set([PROFIT_WITH_PREP_COL, PROFIT_PREPPED_COL])
  shown.forEach((server, rowIdx) => {
    if (server.serverName === bestWithPrepServer) highlightCells.add(`${rowIdx},${PROFIT_WITH_PREP_COL}`)
    if (server.serverName === bestPreppedServer) highlightCells.add(`${rowIdx},${PROFIT_PREPPED_COL}`)
  })

  return {
    title:
      servers.length > maxRows
        ? `Targets (top ${maxRows} of ${servers.length} hackable)`
        : `Targets (${servers.length} hackable)`,
    columns: [
      col("Server", "left", W.server),
      col("Lvl", "right"),
      col("Max Money", "right"),
      col("Threshold", "right"),
      col("$/sec", "right"),
      col("Prepped $/s", "right"),
      col("Weaken", "right"),
      col("Batch RAM", "right"),
      col("Batches", "right"),
    ],
    rows: shown.map((server) => [
      server.serverName,
      server.hackLevel.toString(),
      ns.format.number(server.moneyMax),
      `${(server.optimalThreshold * 100).toFixed(2)}%`,
      `${ns.format.number(server.moneyPerSecond)}/s`,
      `${ns.format.number(server.moneyPerSecondPrepped)}/s`,
      ns.format.time(server.weakenTime),
      ns.format.ram(server.batchRam),
      server.batches.toString(),
    ]),
    highlightCells,
    activeHeaderColumns,
  }
}

export interface BestTargetResult {
  serverName: string
  hackThreshold: number
  moneyPerSecond: number
  servers: ServerProfitability[]
  thresholdComparison: ThresholdComparisonRow[]
  /** The threshold rows of every analysed server, for a caller that batches another one than the best. */
  thresholdByServer: Map<string, ThresholdComparisonRow[]>
}

export interface ServerProfitability {
  serverName: string
  hackLevel: number
  moneyMax: number
  weakenTime: number
  optimalThreshold: number
  /** $/s amortizing one prep over batchCycles */
  moneyPerSecond: number
  /** $/s if the server is already prepped (no prep time in denominator) */
  moneyPerSecondPrepped: number
  batchRam: number
  batches: number
  /** Milliseconds one batch cycle takes at the optimal threshold (0 when nothing fits). */
  cycleTime: number
}

function findOptimalThresholdRowIndex(rows: ThresholdComparisonRow[], optimalThreshold: number): number {
  if (rows.length === 0) return -1
  let bestIdx = 0
  let bestDist = Math.abs(rows[0].threshold - optimalThreshold)
  for (let i = 1; i < rows.length; i++) {
    const dist = Math.abs(rows[i].threshold - optimalThreshold)
    if (dist < bestDist) {
      bestDist = dist
      bestIdx = i
    }
  }
  return bestIdx
}

export function buildThresholdComparisonTableConfig(
  ns: NS,
  serverName: string,
  rows: ThresholdComparisonRow[],
  optimalThreshold: number
): ReactTableConfig {
  const optimalDisplayIndex = findOptimalThresholdRowIndex(rows, optimalThreshold)
  const fmtTime = (ms: number) => formatGameTimeMs(ms, (m) => ns.format.time(m))

  return {
    title: `${serverName} threshold comparison (${rows.length} thresholds)`,
    columns: [
      { header: "Threshold", align: "right" },
      { header: "Cycle Time", align: "right" },
      { header: "$/Batch", align: "right" },
      { header: "$/Cycle", align: "right" },
      { header: "Batches", align: "right" },
      { header: "Batch RAM", align: "right" },
      { header: "$/sec", align: "right" },
    ],
    rows: rows.map((row) => [
      `${(row.threshold * 100).toFixed(2)}%`,
      fmtTime(row.cycleTime),
      ns.format.number(row.moneyPerBatch),
      ns.format.number(row.moneyPerCycle),
      row.batches.toString(),
      ns.format.ram(row.batchRam),
      `${ns.format.number(row.moneyPerSecond)}/s`,
    ]),
    selectedRowIndex: optimalDisplayIndex >= 0 ? optimalDisplayIndex : undefined,
    highlightCells: optimalDisplayIndex >= 0 ? new Set([`${optimalDisplayIndex},6`]) : undefined,
    activeHeaderColumns: new Set([6]),
  }
}

/**
 * Analyze all hackable servers and return detailed profitability data
 * @param totalMaxRam - Total RAM across all nodes (for calculating total batches)
 * @param nodeRamLimit - constrains single operation size
 * @param nodes - Array of node names to use for prep time calculation
 * @param batchCycles - Number of batch cycles to weight against prep time (default: 3)
 * @returns Array of servers sorted by profitability (best first)
 */
export async function analyzeAllServers(
  ns: NS,
  totalMaxRam: number,
  nodeRamLimit: number,
  myCores: number,
  batchDelay: number,
  nodes: string[],
  playerHackLevel?: number,
  batchCycles: number = 20,
  options: BatchOptions = DEFAULT_BATCH_OPTIONS
): Promise<{ servers: ServerProfitability[]; thresholdByServer: Map<string, ThresholdComparisonRow[]> }> {
  // Get all servers
  const knownServers = new Set<string>()
  crawl(ns, knownServers)

  const player = ns.getPlayer()
  const maxHackLevel = playerHackLevel ?? player.skills.hacking

  // Get constants
  const hackScriptRam = ns.getScriptRam("/hacking/hack.js")
  const weakenScriptRam = ns.getScriptRam("/hacking/weaken.js")
  const growScriptRam = ns.getScriptRam("/hacking/grow.js")

  // Filter servers we can hack
  const hackableServers = Array.from(knownServers).filter((serverName) => {
    const server = ns.getServer(serverName)
    return server.requiredHackingSkill! <= maxHackLevel && server.moneyMax! > 0 && server.hasAdminRights
  })

  const profitabilityData: ServerProfitability[] = []
  const thresholdByServer = new Map<string, ThresholdComparisonRow[]>()

  const thresholdOptionsBase = {
    totalMaxRam,
    nodeRamLimit,
    myCores,
    batchDelay,
    nodes,
    batchCycles,
    player,
    hackScriptRam,
    weakenScriptRam,
    growScriptRam,
    options,
  }

  for (const targetName of hackableServers) {
    const prepTimeResult = await prepareServerMultiNode(ns, nodes, targetName, {
      dryRun: true,
      showVerbose: false,
      options,
    })
    const prepTime = prepTimeResult.totalTime

    const server = ns.getServer(targetName)
    server.hackDifficulty = server.minDifficulty
    server.moneyAvailable = server.moneyMax
    const moneyMax = server.moneyMax!

    const weakenTime = ns.formulas.hacking.weakenTime(server, player)

    const analysis = analyzeServerThresholds(ns, server, {
      ...thresholdOptionsBase,
      prepTime,
    })

    thresholdByServer.set(targetName, analysis.rows)

    profitabilityData.push({
      serverName: targetName,
      hackLevel: server.requiredHackingSkill!,
      moneyMax: moneyMax,
      weakenTime: weakenTime,
      optimalThreshold: analysis.optimalThreshold,
      moneyPerSecond: analysis.bestMoneyPerSecond,
      moneyPerSecondPrepped: analysis.bestMoneyPerSecondPrepped,
      batchRam: analysis.bestBatchRam,
      batches: analysis.bestBatches,
      cycleTime: analysis.rows.find((row) => row.threshold === analysis.optimalThreshold)?.cycleTime ?? 0,
    })
  }

  // Sort by money per second (descending)
  profitabilityData.sort((a, b) => b.moneyPerSecond - a.moneyPerSecond)

  return { servers: profitabilityData, thresholdByServer }
}

export async function findBestTarget(
  ns: NS,
  totalMaxRam: number,
  nodeRamLimit: number,
  myCores: number,
  batchDelay: number,
  nodes: string[],
  playerHackLevel?: number,
  batchCycles: number = 3,
  logMessage?: (message: string) => void,
  options: BatchOptions = DEFAULT_BATCH_OPTIONS
): Promise<BestTargetResult> {
  const { servers: profitabilityData, thresholdByServer } = await analyzeAllServers(
    ns,
    totalMaxRam,
    nodeRamLimit,
    myCores,
    batchDelay,
    nodes,
    playerHackLevel,
    batchCycles,
    options
  )

  logMessage?.(`Analyzed ${profitabilityData.length} hackable servers`)

  const best = profitabilityData[0]

  if (!best) {
    throw new Error("No hackable servers found!")
  }

  return {
    serverName: best.serverName,
    hackThreshold: best.optimalThreshold,
    moneyPerSecond: best.moneyPerSecond,
    servers: profitabilityData,
    thresholdComparison: thresholdByServer.get(best.serverName) ?? [],
    thresholdByServer,
  }
}

export async function main(ns: NS) {
  const playerHackLevel = ns.args[0] ? Number(ns.args[0]) : undefined

  // Get all nodes and calculate total RAM
  const nodes = getAllNodes(ns)
  if (nodes.length === 0) {
    nodes.push("home")
  }

  const totalMaxRam = nodes.reduce((sum, node) => sum + getEffectiveMaxRam(ns, node), 0)
  const nodeRamLimit = Math.min(...nodes.map((node) => getEffectiveMaxRam(ns, node)))
  const myCores = ns.getServer(nodes[0]).cpuCores

  const result = await findBestTarget(ns, totalMaxRam, nodeRamLimit, myCores, 20, nodes, playerHackLevel, 3)

  ns.tprint(buildTable(buildProfitabilityTableConfig(ns, result.servers)))
  ns.tprint("")
  ns.tprint(
    `Best target: ${result.serverName} (${(result.hackThreshold * 100).toFixed(2)}%, ${ns.format.number(result.moneyPerSecond)}/s)`
  )
}
