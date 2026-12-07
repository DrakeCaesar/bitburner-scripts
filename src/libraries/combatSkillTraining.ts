import type { CompanyName, JobField, JobName, NS } from "@ns"
import {
  GYM_CITY,
  GYM_NAME,
  combatGymExpPerSecond,
  getCombatGymSkillLevel,
  startGymWorkout,
  type CombatGymSkill,
} from "./gymWorkout.js"
import {
  buildCombatSkillPositionRows,
  buildCombatSkillPositionTableConfig,
  CHARISMA_GRIND_THRESHOLD,
  getActiveMegacorp,
  getMegacorpSkillTrainingOffer,
  tickInfiltrationMegacorpWork,
  VOLHAVEN_CITY,
} from "./megacorpWork.js"
import { travelToInfiltrationCity } from "./infiltration/infiltrationTargets.js"
import { areAllInfiltrationsDoable, canAffordInfiltrationTravel } from "./infiltration/infiltrationTargets.js"
import { isInfiltrationAugmentUnlockPhase } from "./infiltration/infiltrationFactionGoals.js"
import { createTailLog, type ScriptLogBuilder } from "./scriptLogUiLayout.js"

export type CombatSkillTrainingMode = "gym" | "megacorp"

export interface CombatSkillTrainingPlan {
  skill: CombatGymSkill
  mode: CombatSkillTrainingMode
  expPerSecond: number
  gymExpPerSecond: number
  megacorpExpPerSecond: number | null
  megacorpGymBaseline: number | null
  skillsBreakdown: string | null
  company?: CompanyName
  position?: JobName
  field?: JobField
}

/**
 * Combat training plan. Megacorp work wins once every infiltration is doable, and also while `rep`
 * mode has no faction rep sink left — company rep is then the only thing that unlocks new factions
 * (and therefore augments). Otherwise it is gym exp for the soonest level-up.
 */
export function getCombatSkillTrainingPlan(ns: NS, skill: CombatGymSkill): CombatSkillTrainingPlan {
  const focus = ns.singularity.isFocused()
  const gymExpPerSecond = combatGymExpPerSecond(ns, skill, focus) ?? 0
  const megacorp = getMegacorpSkillTrainingOffer(ns, focus)
  const megacorpExpPerSecond = megacorp?.expPerSecond ?? null
  const megacorpGymBaseline = megacorp?.gymBaseline ?? null
  const activeCompany = getActiveMegacorp(ns)

  const hasMegacorpWork = areAllInfiltrationsDoable(ns) || isInfiltrationAugmentUnlockPhase(ns)

  if (hasMegacorpWork && activeCompany != null) {
    return {
      skill,
      mode: "megacorp",
      expPerSecond: megacorpExpPerSecond ?? 0,
      gymExpPerSecond,
      megacorpExpPerSecond,
      megacorpGymBaseline,
      skillsBreakdown: megacorp?.skillsBreakdown ?? null,
      company: megacorp?.company ?? activeCompany,
      position: megacorp?.position,
      field: megacorp?.field,
    }
  }

  return {
    skill,
    mode: "gym",
    expPerSecond: gymExpPerSecond,
    gymExpPerSecond,
    megacorpExpPerSecond,
    megacorpGymBaseline,
    skillsBreakdown: megacorp?.skillsBreakdown ?? null,
  }
}

/** Add the megacorp-vs-gym table for one combat skill to an existing log (e.g. one tail tab). */
export function buildCombatSkillTrainingTable(ns: NS, log: ScriptLogBuilder, skill: CombatGymSkill): void {
  const plan = getCombatSkillTrainingPlan(ns, skill)
  const company = getActiveMegacorp(ns)

  if (!company) {
    log.text(`Combat ${skill}: no active megacorp (gym ${ns.format.number(plan.gymExpPerSecond)}/s)`)
    return
  }

  const trainingPosition = plan.mode === "megacorp" ? (plan.position ?? null) : null
  const rows = buildCombatSkillPositionRows(ns, company, {
    focus: ns.singularity.isFocused(),
    trainingPosition,
  })

  if (rows.length === 0) {
    log.text(`Combat ${skill} @ ${company}: no positions (gym ${ns.format.number(plan.gymExpPerSecond)}/s)`)
    return
  }

  log.table(buildCombatSkillPositionTableConfig(ns, rows, skill, company, plan.gymExpPerSecond, plan.mode))
}

/** Tail table of every megacorp position vs gym for one combat skill. */
export async function renderCombatSkillTrainingTable(ns: NS, skill: CombatGymSkill): Promise<void> {
  const log = createTailLog()
  buildCombatSkillTrainingTable(ns, log, skill)
  await log.render(ns)
}

/** Train combat via gym until all infiltrations doable, then megacorp rep grind. */
export async function prepareCombatSkillTraining(ns: NS, skill: CombatGymSkill): Promise<void> {
  if (ns.singularity.getCurrentWork()?.type === "FACTION") {
    ns.print("Skipping combat training; faction work active")
    return
  }

  const plan = getCombatSkillTrainingPlan(ns, skill)
  const focus = ns.singularity.isFocused()

  if (plan.mode === "megacorp") {
    const activeCompany = getActiveMegacorp(ns)
    if (activeCompany && ns.getPlayer().skills.charisma < CHARISMA_GRIND_THRESHOLD) {
      if (ns.getPlayer().city !== VOLHAVEN_CITY) {
        if (!canAffordInfiltrationTravel(ns)) {
          ns.print(`Skipping charisma study; cannot afford travel to ${VOLHAVEN_CITY}`)
          return
        }
        ns.print(`Traveling to ${VOLHAVEN_CITY} for charisma study`)
        if (!(await travelToInfiltrationCity(ns, VOLHAVEN_CITY))) {
          ns.print(`Travel to ${VOLHAVEN_CITY} failed; skipping charisma study`)
          return
        }
      }
    }

    const result = tickInfiltrationMegacorpWork(ns, focus)
    if (result.ok) {
      const jobLabel =
        result.position != null && result.company != null
          ? `${result.company} ${result.position}`
          : (result.company ?? "megacorp")
      const reason = areAllInfiltrationsDoable(ns)
        ? "all infiltrations doable"
        : "rep mode: unlocking megacorp factions"
      ns.print(`Megacorp (${reason}): ${jobLabel} — ${result.message}`)
      return
    }
    ns.print(`Megacorp work failed: ${result.message}; falling back to gym`)
  }

  if (ns.getPlayer().city !== GYM_CITY) {
    if (!canAffordInfiltrationTravel(ns)) {
      ns.print(`Skipping gym; cannot afford travel to ${GYM_CITY}`)
      return
    }
    ns.print(`Traveling to ${GYM_CITY} for gym (${skill})`)
    if (!(await travelToInfiltrationCity(ns, GYM_CITY))) {
      ns.print(`Travel to ${GYM_CITY} failed; skipping gym`)
      return
    }
  }

  const level = getCombatGymSkillLevel(ns, skill)
  const megacorpNote =
    plan.megacorpExpPerSecond != null && plan.megacorpGymBaseline != null
      ? `, megacorp ${plan.skillsBreakdown ?? ""} ${ns.format.number(plan.megacorpExpPerSecond)}/s vs gym ${ns.format.number(plan.megacorpGymBaseline)}/s`
      : ""
  ns.print(`Gym: ${GYM_NAME} (${skill}, level ${level}, ${ns.format.number(plan.gymExpPerSecond)}/s${megacorpNote})`)
  startGymWorkout(ns, skill, focus)
}
