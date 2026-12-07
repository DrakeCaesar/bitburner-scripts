import { NS } from "@ns"
import { buildCombatSkillTrainingTable, prepareCombatSkillTraining } from "./libraries/combatSkillTraining.js"
import { getSoonestLevelCombatGymSkill, type CombatGymSkill } from "./libraries/gymWorkout.js"
import { getActiveMegacorp } from "./libraries/megacorpWork.js"
import { syncTrustedKeyInjection } from "./libraries/infiltration/infiltrationKeyInput.js"
import { isInfiltrationActive } from "./libraries/infiltration/infiltrationNavigation.js"
import { runInfiltrationForTarget } from "./libraries/infiltration/infiltrationRun.js"
import {
  InfiltrationRunStatsTracker,
  formatCombatSkillTrainingDomLines,
  formatInfiltrationRunViewLines,
} from "./libraries/infiltration/infiltrationRunStats.js"
import {
  formatInfiltrationViewText,
  refreshInfiltrationDomWindow,
  setupInfiltrationSolver,
  shutdownInfiltrationSolver,
  type InfiltrationSolverState,
} from "./libraries/infiltration/infiltrationSolver.js"
import {
  canAffordInfiltrationTravel,
  getBestInfiltrationTarget,
  getBestInfiltrationTargetForPlayer,
  getInfiltrationApi,
  getInfiltrationVictoryRewardPathsForTarget,
  getInfiltrationRewardPerLevel,
  INFILTRATION_TRAVEL_COST,
  isInfiltrationMoneyMode,
  isInfiltrationReputationMode,
} from "./libraries/infiltration/infiltrationTargets.js"
import {
  getInfiltrationRewardGoal,
  getInfiltrationTradeFaction,
  isInfiltrationAugmentUnlockPhase,
} from "./libraries/infiltration/infiltrationFactionGoals.js"
import {
  collectInfiltrationVictoryReward,
  isInfiltrationVictoryScreen,
} from "./libraries/infiltration/infiltrationVictory.js"
import {
  createTabbedTailLog,
  openTailLog,
  renderTabbedTailLog,
  type TabbedScriptLogBuilder,
} from "./libraries/scriptLogUiLayout.js"

/**
 * Overlay window with the live infiltration state. Off: the same lines are shown in the tail's
 * Infiltration tab, and the tail stays visible while an infiltration runs.
 */
const SHOW_INFILTRATION_DOM_WINDOW = false
const SHOW_COMBAT_TRAINING_TABLE = true
const SHOW_MINIGAME_INFO = false
/** Set false to let minigames time out without sending keys (testing). */
const SOLVE_MINIGAMES = true

const TAIL_TAB_TRAINING = "training"
const TAIL_TAB_INFILTRATION = "infiltration"

const CHECK_INTERVAL_MS = 2000
const WORKOUT_SCRIPT = "workout.js"

/** Redraw both tail tabs: training plan table plus the live view the overlay used to show. */
async function renderInfiltrationTail(
  ns: NS,
  tailLog: TabbedScriptLogBuilder,
  solver: InfiltrationSolverState,
  trainingStat: CombatGymSkill
): Promise<void> {
  tailLog.clearPanels()
  const trainingTab = tailLog.tab(TAIL_TAB_TRAINING)
  if (SHOW_COMBAT_TRAINING_TABLE) {
    buildCombatSkillTrainingTable(ns, trainingTab, trainingStat)
  } else {
    trainingTab.text(`Combat training: ${trainingStat}`)
  }
  tailLog.tab(TAIL_TAB_INFILTRATION).text(formatInfiltrationViewText(ns, solver))
  await renderTabbedTailLog(ns, tailLog)
}

function killConflictingScripts(ns: NS): void {
  const scriptName = ns.getScriptName()
  for (const proc of ns.ps(ns.getHostname())) {
    if (proc.pid === ns.pid) continue
    if (proc.filename === scriptName || proc.filename === WORKOUT_SCRIPT) {
      ns.kill(proc.pid)
    }
  }
}

function maybeSwitchGymTraining(ns: NS, trainingStat: CombatGymSkill): CombatGymSkill {
  const next = getSoonestLevelCombatGymSkill(ns)
  if (next === trainingStat) return trainingStat
  ns.print(`Switching combat training from ${trainingStat} to ${next} (soonest level-up)`)
  return next
}

function syncTrainingDom(ns: NS, solver: InfiltrationSolverState, trainingStat: CombatGymSkill): void {
  solver.trainingSkill = trainingStat
  refreshInfiltrationDomWindow(ns, solver)
}

function getTailTitle(ns: NS): string {
  if (isInfiltrationMoneyMode(ns)) return "Auto Infiltration (money)"
  if (isInfiltrationReputationMode(ns)) return "Auto Infiltration (rep)"
  return "Auto Infiltration"
}

export async function main(ns: NS): Promise<void> {
  ns.disableLog("sleep")

  if (!getInfiltrationApi(ns)) {
    ns.print("ERROR: ns.infiltration API is not available")
    return
  }

  killConflictingScripts(ns)

  const solver = setupInfiltrationSolver(ns, {
    showDomWindow: SHOW_INFILTRATION_DOM_WINDOW,
    showMinigameInfo: SHOW_MINIGAME_INFO,
    solveMinigames: SOLVE_MINIGAMES,
    collectVictoryReward: collectInfiltrationVictoryReward,
    isVictoryScreen: isInfiltrationVictoryScreen,
    formatTrainingLines: formatCombatSkillTrainingDomLines,
  })
  ns.atExit(() => shutdownInfiltrationSolver(solver))
  openTailLog(ns, getTailTitle(ns))
  const tailLog = createTabbedTailLog(
    [
      { id: TAIL_TAB_TRAINING, label: "Training" },
      { id: TAIL_TAB_INFILTRATION, label: "Infiltration" },
    ],
    {},
    { lazyInactivePanels: true }
  )
  if (!SOLVE_MINIGAMES) {
    ns.print("Minigame solver disabled; waiting for minigames to fail")
  }
  if (isInfiltrationReputationMode(ns)) {
    const megacorp = getActiveMegacorp(ns)
    if (megacorp != null && isInfiltrationAugmentUnlockPhase(ns)) {
      ns.print(
        `Rep mode: no joined faction has a rep gate left; working ${megacorp} for company rep.` +
          " Infiltration rewards sell until a faction is joinable."
      )
    } else if (getInfiltrationRewardGoal(ns) === "money") {
      ns.print("Rep mode: no joined faction has a rep gate left and no megacorp faction is pending; rewards are sold.")
    }
  }
  const runStats = new InfiltrationRunStatsTracker()
  solver.runStats = runStats
  solver.formatRunViewLines = (viewNs) => formatInfiltrationRunViewLines(viewNs, runStats.getView(viewNs))
  let trainingStat = getSoonestLevelCombatGymSkill(ns)
  syncTrainingDom(ns, solver, trainingStat)
  await renderInfiltrationTail(ns, tailLog, solver, trainingStat)

  try {
    while (true) {
      trainingStat = maybeSwitchGymTraining(ns, trainingStat)
      syncTrainingDom(ns, solver, trainingStat)
      await renderInfiltrationTail(ns, tailLog, solver, trainingStat)

      const rewardGoal = getInfiltrationRewardGoal(ns)
      const grindFaction = rewardGoal === "reputation" ? getInfiltrationTradeFaction(ns) : null
      const globalBest = getBestInfiltrationTarget(ns, rewardGoal, undefined, grindFaction)
      const playerCity = ns.getPlayer().city
      const target = getBestInfiltrationTargetForPlayer(ns, rewardGoal, grindFaction)

      if (!target) {
        if (globalBest != null && globalBest.city !== playerCity && !canAffordInfiltrationTravel(ns)) {
          ns.print(
            `Cannot afford travel (${ns.format.number(INFILTRATION_TRAVEL_COST)}) and no targets in ${playerCity}. Waiting...`
          )
        } else {
          ns.print("No infiltration targets available. Waiting...")
        }
        syncTrustedKeyInjection()
        await ns.sleep(CHECK_INTERVAL_MS)
        continue
      }

      if (
        globalBest != null &&
        target !== globalBest &&
        globalBest.city !== playerCity &&
        !canAffordInfiltrationTravel(ns)
      ) {
        ns.print(
          `Cannot afford travel (${ns.format.number(INFILTRATION_TRAVEL_COST)}); using ${target.name} in ${playerCity}`
        )
      }

      const rewardPaths = getInfiltrationVictoryRewardPathsForTarget(ns, target, rewardGoal, grindFaction)
      const rewardPerLevel =
        rewardGoal === "reputation"
          ? rewardPaths.effectiveRep / target.data.maxClearanceLevel
          : getInfiltrationRewardPerLevel(target, rewardGoal)
      const rewardLabel =
        rewardGoal === "reputation"
          ? `rep ${ns.format.number(rewardPaths.effectiveRep)} (${rewardPaths.chosenPath}, ${ns.format.number(rewardPerLevel)}/lvl, ${target.data.maxClearanceLevel} lvls)`
          : `cash ${ns.format.number(target.data.reward.sellCash)} (${ns.format.number(rewardPerLevel)}/lvl, ${target.data.maxClearanceLevel} lvls)`
      ns.print(
        `Target: ${target.name} (${target.city}, ${target.tier}, rating ${target.rating.toFixed(0)}, ${rewardLabel})`
      )

      if (isInfiltrationActive()) {
        ns.print("Infiltration already in progress; waiting for completion...")
      }

      await prepareCombatSkillTraining(ns, trainingStat)
      syncTrainingDom(ns, solver, trainingStat)

      runStats.beginCycle(ns, target, rewardGoal, grindFaction)
      const outcome = await runInfiltrationForTarget(ns, target, {
        solver,
        onTick: (tickNs) => renderInfiltrationTail(tickNs, tailLog, solver, trainingStat),
      })

      switch (outcome) {
        case "victory":
          runStats.completeCycle()
          trainingStat = maybeSwitchGymTraining(ns, trainingStat)
          ns.print(`Done: ${target.name}. Re-running best ${rewardGoal} target.`)
          break
        case "cancelled":
          runStats.abandonCycle()
          ns.print("Infiltration cancelled. Stopping auto script.")
          return
        case "travel_failed":
          runStats.abandonCycle()
          ns.print(`Travel failed for ${target.city}. Retrying.`)
          break
        case "visit_failed":
          runStats.abandonCycle()
          ns.print(`Visit failed for ${target.name}. Retrying.`)
          break
        case "timeout":
          runStats.abandonCycle()
          ns.print(`Timed out on ${target.name}. Retrying.`)
          break
      }

      await prepareCombatSkillTraining(ns, trainingStat)
      syncTrainingDom(ns, solver, trainingStat)
      syncTrustedKeyInjection()
    }
  } finally {
    shutdownInfiltrationSolver(solver)
  }
}
