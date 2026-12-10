import { NS, ProgramName } from "@ns"
import { autoNuke } from "../autoNuke.js"
import { purchaseTorRouter } from "../libraries/purchasePrograms.js"
import { FORMULAS_PROGRAM, readReport, writeReport, type PlannerReport } from "../libraries/orchestrator/state.js"

/**
 * Orchestrator task: network and home upkeep, then exit.
 *
 * 1. TOR router and the five port openers (each as soon as it is affordable — they open servers for
 *    the farm, the batcher and the faction backdoors), then Formulas.exe once it is cheap relative to
 *    cash.
 * 2. Nuke everything nukeable and backdoor the faction servers (autoNuke).
 * 3. Home RAM, then cores. Both survive augmentation installs, so they are never wasted, but while the
 *    planner says a buy is close (`saving`) only small upgrades go through.
 *
 * Kept free of the augmentation catalog so it fits next to the supervisor on a fresh 32 GB home.
 */

const PORT_OPENERS: ReadonlyArray<{ name: ProgramName; cost: number }> = [
  { name: "BruteSSH.exe", cost: 500e3 },
  { name: "FTPCrack.exe", cost: 1.5e6 },
  { name: "relaySMTP.exe", cost: 5e6 },
  { name: "HTTPWorm.exe", cost: 30e6 },
  { name: "SQLInject.exe", cost: 250e6 },
]
const FORMULAS_COST = 5e9
/** Formulas.exe is bought once it costs at most this share of cash. */
const FORMULAS_CASH_SHARE = 0.5

/** Share of cash one home upgrade may cost, normally and while saving for augmentations. */
const HOME_RAM_CASH_SHARE = 0.5
const HOME_RAM_CASH_SHARE_SAVING = 0.1
const HOME_CORES_CASH_SHARE = 0.25
const HOME_CORES_CASH_SHARE_SAVING = 0.05
/** Upper bound on upgrades per run, so one run never loops for long. */
const MAX_UPGRADES_PER_RUN = 8

function cash(ns: NS): number {
  return ns.getServerMoneyAvailable("home")
}

function buyPrograms(ns: NS, log: (line: string) => void): string | null {
  if (!ns.hasTorRouter()) {
    if (!purchaseTorRouter(ns, log)) return "TOR router ($200k)"
  }
  for (const program of PORT_OPENERS) {
    if (ns.fileExists(program.name, "home")) continue
    if (cash(ns) < program.cost || !ns.singularity.purchaseProgram(program.name)) {
      return `${program.name} ($${ns.format.number(program.cost)})`
    }
    log(`Bought ${program.name}`)
  }
  if (!ns.fileExists(FORMULAS_PROGRAM, "home")) {
    if (cash(ns) * FORMULAS_CASH_SHARE < FORMULAS_COST || !ns.singularity.purchaseProgram(FORMULAS_PROGRAM)) {
      return `${FORMULAS_PROGRAM} ($${ns.format.number(FORMULAS_COST)})`
    }
    log(`Bought ${FORMULAS_PROGRAM}`)
  }
  return null
}

function upgradeHome(ns: NS, saving: boolean, log: (line: string) => void): void {
  const ramShare = saving ? HOME_RAM_CASH_SHARE_SAVING : HOME_RAM_CASH_SHARE
  const coresShare = saving ? HOME_CORES_CASH_SHARE_SAVING : HOME_CORES_CASH_SHARE

  for (let i = 0; i < MAX_UPGRADES_PER_RUN; i++) {
    const ramCost = ns.singularity.getUpgradeHomeRamCost()
    if (!Number.isFinite(ramCost) || ramCost > cash(ns) * ramShare) break
    if (!ns.singularity.upgradeHomeRam()) break
    log(`Home RAM -> ${ns.format.ram(ns.getServerMaxRam("home"))} for $${ns.format.number(ramCost)}`)
  }
  for (let i = 0; i < MAX_UPGRADES_PER_RUN; i++) {
    const coresCost = ns.singularity.getUpgradeHomeCoresCost()
    if (!Number.isFinite(coresCost) || coresCost > cash(ns) * coresShare) break
    if (!ns.singularity.upgradeHomeCores()) break
    log(`Home cores -> ${ns.getServer("home").cpuCores} for $${ns.format.number(coresCost)}`)
  }
}

export async function main(ns: NS): Promise<void> {
  ns.disableLog("ALL")
  const events: string[] = []
  const log = (line: string) => {
    events.push(line)
    ns.print(line)
  }

  const nextProgram = buyPrograms(ns, log)
  await autoNuke(ns, log)

  const planner = readReport<PlannerReport>(ns, "planner")
  const saving = planner?.saving ?? false
  upgradeHome(ns, saving, log)

  const ramCost = ns.singularity.getUpgradeHomeRamCost()
  const lines = [
    nextProgram != null ? `next program: ${nextProgram}` : "all programs owned",
    `next home RAM: $${ns.format.number(ramCost)}` + (saving ? " (saving for augs)" : ""),
  ]
  writeReport(ns, "upkeep", { at: Date.now(), lines, events })
}
