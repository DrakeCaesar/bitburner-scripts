import { CrimeType, FactionName, FactionWorkType, NS } from "@ns"
import {
  FORMULAS_PROGRAM,
  readReport,
  writeReport,
  type PlannerReport,
  type WorkReport,
} from "../libraries/orchestrator/state.js"

/**
 * Orchestrator task: choose what the player does, start it if it changed, then exit.
 *
 * - Faction work for the planner's first rep target that still needs rep (best rep/s job).
 * - Otherwise crime for money, the best expected $/s.
 *
 * Only an idle player, or one doing crime or faction work (what this task starts), is redirected.
 * Classes, company work, grafting and program creation are treated as the user's choice and left
 * alone. The current focus state is kept, so the game is never pulled onto the work screen.
 *
 * The rep targets come from the planner's report, so this script needs none of the augmentation
 * API and stays small enough to run beside the supervisor on a fresh 32 GB home.
 */

/** Crime durations (ms) from the game's crime table; the formulas API has chance and gains but no time. */
const CRIME_TIME_MS: Readonly<Record<CrimeType, number>> = {
  Shoplift: 2e3,
  "Rob Store": 60e3,
  Mug: 4e3,
  Larceny: 90e3,
  "Deal Drugs": 10e3,
  "Bond Forgery": 300e3,
  "Traffick Arms": 40e3,
  Homicide: 3e3,
  "Grand Theft Auto": 80e3,
  Kidnap: 120e3,
  Assassination: 300e3,
  Heist: 600e3,
}
/** Without Formulas.exe there is no chance estimate; mugging is a solid early default. */
const FALLBACK_CRIME = "Mug" as CrimeType
const FALLBACK_WORK_ORDER: readonly FactionWorkType[] = ["hacking", "field", "security"]

function hasFormulas(ns: NS): boolean {
  return ns.fileExists(FORMULAS_PROGRAM, "home")
}

function bestCrime(ns: NS): CrimeType {
  if (!hasFormulas(ns)) return FALLBACK_CRIME
  const player = ns.getPlayer()
  let best = FALLBACK_CRIME
  let bestRate = -1
  for (const crime of Object.values(ns.enums.CrimeType)) {
    const time = CRIME_TIME_MS[crime]
    const chance = ns.formulas.work.crimeSuccessChance(player, crime)
    const rate = (ns.formulas.work.crimeGains(player, crime).money * chance) / time
    if (rate > bestRate) {
      best = crime
      bestRate = rate
    }
  }
  return best
}

function bestFactionWork(ns: NS, faction: FactionName): FactionWorkType | null {
  const types = ns.singularity.getFactionWorkTypes(faction)
  if (types.length === 0) return null
  if (!hasFormulas(ns)) return FALLBACK_WORK_ORDER.find((type) => types.includes(type)) ?? types[0]

  const player = ns.getPlayer()
  const favor = ns.singularity.getFactionFavor(faction)
  let best = types[0]
  let bestRep = -1
  for (const type of types) {
    const rep = ns.formulas.work.factionGains(player, type, favor).reputation
    if (rep > bestRep) {
      best = type
      bestRep = rep
    }
  }
  return best
}

function pickRepTarget(ns: NS): { faction: FactionName; augment: string; requiredRep: number } | null {
  const planner = readReport<PlannerReport>(ns, "planner")
  if (planner == null) return null
  const factions = new Set<string>(ns.getPlayer().factions)
  for (const target of planner.repTargets) {
    if (!factions.has(target.faction)) continue
    const faction = target.faction as FactionName
    if (ns.singularity.getFactionRep(faction) >= target.requiredRep) continue
    if (ns.singularity.getFactionWorkTypes(faction).length === 0) continue
    return { faction, augment: target.augment, requiredRep: target.requiredRep }
  }
  return null
}

export async function main(ns: NS): Promise<void> {
  ns.disableLog("ALL")
  const events: string[] = []
  const report = (activity: string, lines: string[]) => {
    const out: WorkReport = { at: Date.now(), activity, lines, events }
    writeReport(ns, "work", out)
  }

  const work = ns.singularity.getCurrentWork()
  if (work != null && work.type !== "CRIME" && work.type !== "FACTION") {
    report(`manual: ${work.type.toLowerCase()}`, ["player is busy with something else, not touching it"])
    return
  }
  const focus = ns.singularity.isFocused()

  const target = pickRepTarget(ns)
  if (target != null) {
    const workType = bestFactionWork(ns, target.faction)
    if (workType != null) {
      const same = work?.type === "FACTION" && work.factionName === target.faction && work.factionWorkType === workType
      if (!same) {
        if (ns.singularity.workForFaction(target.faction, workType, focus)) {
          events.push(`Working for ${target.faction} (${workType})`)
        }
      }
      const rep = ns.singularity.getFactionRep(target.faction)
      report(`faction: ${target.faction} (${workType})`, [
        `${ns.format.number(rep)} / ${ns.format.number(target.requiredRep)} rep for ${target.augment}`,
      ])
      return
    }
  }

  const crime = bestCrime(ns)
  if (!(work?.type === "CRIME" && work.crimeType === crime)) {
    ns.singularity.commitCrime(crime, focus)
    events.push(`Committing ${crime}`)
  }
  report(`crime: ${crime}`, [target == null ? "no faction rep to farm, earning money" : "faction offers no work"])
}
