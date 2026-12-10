import { FactionName, NS } from "@ns"
import { getAugmentData, getNextUnaffordablePlannedAugment } from "../libraries/augmentations.js"
import { gatherAugmentTargets, prioritizeTargets } from "../libraries/factionWork.js"
import { evaluateGoalTree, flattenGoalLines, type GoalStatus } from "../libraries/orchestrator/goalTree.js"
import {
  DEFAULT_MIN_AUGS_PER_INSTALL,
  writeReport,
  type PlannerReport,
  type RepTarget,
} from "../libraries/orchestrator/state.js"
import { getWorldDaemonBackdoorGoal, RED_PILL_AUGMENT } from "../libraries/orchestrator/worldDemonGoals.js"

/**
 * Orchestrator task: plan the augmentation cycle, then exit.
 *
 * - Rep targets: unowned augmentations in joined factions we lack the rep for, smallest gap first,
 *   The Red Pill ahead of everything. The work task farms rep for the first one.
 * - Buy now: The Red Pill is affordable, or at least `minAugs` augmentations are affordable together
 *   and the next one would take longer than MAX_WAIT_MS of script income. The buyAugs task then buys
 *   and asks before installing.
 * - Saving: enough augmentations have rep but not money; upkeep holds back on large home upgrades.
 *
 * Args: [minAugs] — augmentations to gather before buying (default DEFAULT_MIN_AUGS_PER_INSTALL).
 */

/** Wait at most this long of script income for the next augmentation before buying what fits. */
const MAX_WAIT_MS = 20 * 60_000
const TARGET_LINES = 3
/** Default DaedalusAugsRequirement; BitNode-10 does not change it. */
const DAEDALUS_AUGS = 30

function statusLabel(status: GoalStatus): string {
  switch (status) {
    case "complete":
      return "done"
    case "active":
      return "now"
    case "blocked":
      return "hold"
    default:
      return "wait"
  }
}

export async function main(ns: NS): Promise<void> {
  ns.disableLog("ALL")
  const minAugsArg = Number(ns.args[0])
  const minAugs = Number.isFinite(minAugsArg) && minAugsArg > 0 ? minAugsArg : DEFAULT_MIN_AUGS_PER_INSTALL

  const player = ns.getPlayer()
  const { affordableSorted, tooExpensiveCumulative } = getAugmentData(ns, player.factions)
  const repQualified = [...affordableSorted, ...tooExpensiveCumulative]

  const targets = prioritizeTargets(gatherAugmentTargets(ns, player.factions), 0, "augments")
  const repTargets: RepTarget[] = targets.map((target) => ({
    faction: target.faction,
    augment: target.augmentName,
    requiredRep: target.requiredRep,
  }))
  const redPillIndex = repTargets.findIndex((target) => target.augment === RED_PILL_AUGMENT)
  if (redPillIndex > 0) repTargets.unshift(...repTargets.splice(redPillIndex, 1))

  // Late in a node a faction may have fewer augmentations left than minAugs; buying all of them is
  // then the best a reset can do.
  const reachable = repQualified.length + new Set(repTargets.map((target) => target.augment)).size
  const neededAugs = Math.max(1, Math.min(minAugs, reachable))

  const redPillAffordable = affordableSorted.some((aug) => aug.name === RED_PILL_AUGMENT)
  const next = getNextUnaffordablePlannedAugment(repQualified, player.money)
  const income = ns.getTotalScriptIncome()[0]
  const waitMs = next == null ? 0 : income > 0 ? (next.moneyNeeded / income) * 1000 : Infinity

  const buyNow =
    redPillAffordable ||
    (affordableSorted.length > 0 && affordableSorted.length >= neededAugs && (next == null || waitMs > MAX_WAIT_MS))
  const saving = !buyNow && repQualified.length >= neededAugs

  const installed = ns.singularity.getOwnedAugmentations(false)
  const queued = ns.singularity.getOwnedAugmentations(true).length - installed.length

  const lines: string[] = [
    `augs: ${affordableSorted.length} affordable, ${repQualified.length} with rep, buying at ${neededAugs}`,
  ]
  if (next != null) {
    const wait = Number.isFinite(waitMs) ? ns.format.time(waitMs) : "no income"
    lines.push(`next: ${next.aug.name} needs $${ns.format.number(next.moneyNeeded)} more (${wait})`)
  }
  lines.push(`installed ${installed.length} / ${DAEDALUS_AUGS} for Daedalus, ${queued} queued for install`)
  if (buyNow) lines.push(redPillAffordable ? "BUY: The Red Pill is affordable" : "BUY: purchase plan is ready")
  else if (saving) lines.push("saving money for augmentations")
  for (const target of repTargets.slice(0, TARGET_LINES)) {
    const rep = ns.singularity.getFactionRep(target.faction as FactionName)
    lines.push(
      `rep: ${target.faction} ${ns.format.number(rep)} / ${ns.format.number(target.requiredRep)} for ${target.augment}`
    )
  }
  if (repTargets.length === 0) lines.push("rep: no faction augmentations left to unlock")

  const goal = evaluateGoalTree(ns, getWorldDaemonBackdoorGoal())
  const goalLines = flattenGoalLines(goal).map(
    (line) =>
      `${"  ".repeat(line.depth)}${line.label}: ${statusLabel(line.status)}` + (line.detail ? ` - ${line.detail}` : "")
  )

  const report: PlannerReport = { at: Date.now(), lines, repTargets, buyNow, saving, goalLines }
  writeReport(ns, "planner", report)
}
