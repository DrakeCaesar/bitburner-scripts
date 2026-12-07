import { NS, type FactionName } from "@ns"
import {
  formatGymTrainingDomLines,
  prepareInfiltrationGymTraining,
} from "./libraries/infiltration/infiltrationGymTraining.js"
import { syncTrustedKeyInjection } from "./libraries/infiltration/infiltrationKeyInput.js"
import { isInfiltrationActive } from "./libraries/infiltration/infiltrationNavigation.js"
import { runInfiltrationForTargetLight } from "./libraries/infiltration/infiltrationRunLight.js"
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
  getInfiltrationRewardPerLevel,
  INFILTRATION_TRAVEL_COST,
  isInfiltrationMoneyMode,
  isInfiltrationReputationMode,
  type InfiltrationRewardGoal,
} from "./libraries/infiltration/infiltrationTargets.js"
import {
  collectInfiltrationVictoryRewardMoney,
  collectInfiltrationVictoryRewardRep,
  isInfiltrationVictoryScreen,
} from "./libraries/infiltration/infiltrationVictoryLight.js"
import { getSoonestLevelCombatGymSkill, type CombatGymSkill } from "./libraries/gymWorkout.js"
import {
  createTabbedTailLog,
  openTailLog,
  renderTabbedTailLog,
  type TabbedScriptLogBuilder,
} from "./libraries/scriptLogUiLayout.js"

/** Overlay window: off, the tail's Infiltration tab shows the same lines. */
const SHOW_INFILTRATION_DOM_WINDOW = false
const SHOW_MINIGAME_INFO = false
const SOLVE_MINIGAMES = true
const CHECK_INTERVAL_MS = 2000
const WORKOUT_SCRIPT = "workout.js"

const TAIL_TAB_TRAINING = "training"
const TAIL_TAB_INFILTRATION = "infiltration"

/**
 * Reward goal from the script args: `rep` trades reputation instead of selling, `money` (the
 * default) always sells. The faction comes from `pickLeastAdvancedFaction`, the joined faction with
 * the least favor; the full script plans by augment rep gaps and falls back to megacorp company rep
 * instead, which is the ~50 GB this script exists to avoid.
 */
function getLightRewardGoal(ns: NS): InfiltrationRewardGoal {
  if (isInfiltrationMoneyMode(ns)) return "money"
  return isInfiltrationReputationMode(ns) ? "reputation" : "money"
}

/** Joined faction with the least favor, i.e. the one furthest from its augment rep requirements. */
function pickLeastAdvancedFaction(ns: NS): FactionName | null {
  let best: FactionName | null = null
  let bestFavor = Infinity
  for (const faction of ns.getPlayer().factions as FactionName[]) {
    const favor = ns.singularity.getFactionFavor(faction)
    if (favor < bestFavor) {
      best = faction
      bestFavor = favor
    }
  }
  return best
}

function getTailTitle(rewardGoal: InfiltrationRewardGoal): string {
  return rewardGoal === "reputation" ? "Auto Infiltration Light (rep)" : "Auto Infiltration Light (money)"
}

async function renderInfiltrationTail(
  ns: NS,
  tailLog: TabbedScriptLogBuilder,
  solver: InfiltrationSolverState,
  trainingStat: CombatGymSkill
): Promise<void> {
  tailLog.clearPanels()
  tailLog.tab(TAIL_TAB_TRAINING).text(formatGymTrainingDomLines(ns, trainingStat).join("\n"))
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

export async function main(ns: NS): Promise<void> {
  ns.disableLog("sleep")

  if (!getInfiltrationApi(ns)) {
    ns.print("ERROR: ns.infiltration API is not available")
    return
  }

  killConflictingScripts(ns)

  const rewardGoal = getLightRewardGoal(ns)
  const collectVictoryReward =
    rewardGoal === "reputation"
      ? async (rewardNs: NS) => {
          const faction = pickLeastAdvancedFaction(rewardNs)
          if (faction) {
            const trade = await collectInfiltrationVictoryRewardRep(rewardNs, faction)
            if (trade.ok) return trade
            rewardNs.print(`Rep trade failed (${trade.detail}); selling instead`)
          }
          return collectInfiltrationVictoryRewardMoney(rewardNs)
        }
      : collectInfiltrationVictoryRewardMoney

  const solver = setupInfiltrationSolver(ns, {
    showDomWindow: SHOW_INFILTRATION_DOM_WINDOW,
    showMinigameInfo: SHOW_MINIGAME_INFO,
    solveMinigames: SOLVE_MINIGAMES,
    collectVictoryReward,
    isVictoryScreen: isInfiltrationVictoryScreen,
    formatTrainingLines: formatGymTrainingDomLines,
  })
  ns.atExit(() => shutdownInfiltrationSolver(solver))
  openTailLog(ns, getTailTitle(rewardGoal))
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

  let trainingStat = getSoonestLevelCombatGymSkill(ns)
  syncTrainingDom(ns, solver, trainingStat)
  await renderInfiltrationTail(ns, tailLog, solver, trainingStat)

  try {
    while (true) {
      trainingStat = maybeSwitchGymTraining(ns, trainingStat)
      syncTrainingDom(ns, solver, trainingStat)
      await renderInfiltrationTail(ns, tailLog, solver, trainingStat)

      const globalBest = getBestInfiltrationTarget(ns, rewardGoal)
      const playerCity = ns.getPlayer().city
      const target = getBestInfiltrationTargetForPlayer(ns, rewardGoal)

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

      const rewardPerLevel = getInfiltrationRewardPerLevel(target, rewardGoal)
      const rewardLabel =
        rewardGoal === "reputation"
          ? `rep ${ns.format.number(target.data.reward.tradeRep)}`
          : `cash ${ns.format.number(target.data.reward.sellCash)}`
      ns.print(
        `Target: ${target.name} (${target.city}, ${target.tier}, rating ${target.rating.toFixed(0)}, ` +
          `${rewardLabel} (${ns.format.number(rewardPerLevel)}/lvl, ${target.data.maxClearanceLevel} lvls))`
      )

      if (isInfiltrationActive()) {
        ns.print("Infiltration already in progress; waiting for completion...")
      }

      await prepareInfiltrationGymTraining(ns, trainingStat)
      syncTrainingDom(ns, solver, trainingStat)

      const outcome = await runInfiltrationForTargetLight(ns, target, {
        solver,
        onTick: (tickNs) => renderInfiltrationTail(tickNs, tailLog, solver, trainingStat),
      })

      switch (outcome) {
        case "victory":
          trainingStat = maybeSwitchGymTraining(ns, trainingStat)
          ns.print(`Done: ${target.name}. Re-running best ${rewardGoal} target.`)
          break
        case "cancelled":
          ns.print("Infiltration cancelled. Stopping auto script.")
          return
        case "travel_failed":
          ns.print(`Travel failed for ${target.city}. Retrying.`)
          break
        case "visit_failed":
          ns.print(`Visit failed for ${target.name}. Retrying.`)
          break
        case "timeout":
          ns.print(`Timed out on ${target.name}. Retrying.`)
          break
      }

      await prepareInfiltrationGymTraining(ns, trainingStat)
      syncTrainingDom(ns, solver, trainingStat)
      syncTrustedKeyInjection()
    }
  } finally {
    shutdownInfiltrationSolver(solver)
  }
}
