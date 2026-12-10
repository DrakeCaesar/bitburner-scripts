import { NS } from "@ns"

/**
 * Shared contract between the orchestrator supervisor and its task scripts.
 *
 * Tasks are short-lived scripts in `orchestrator/` that do one job and exit. Each writes a JSON
 * report to `orchestrator/data/<task>.txt`, which the supervisor (and other tasks) read back.
 * `ns.read` / `ns.write` cost no RAM, so the files are the cheap channel between scripts — a task
 * that needs the planner's output reads its report instead of importing the planner's API calls.
 */

export type TaskId = "work" | "upkeep" | "factions" | "planner" | "buyAugs"

export const TASK_SCRIPTS: Readonly<Record<TaskId, string>> = {
  work: "orchestrator/work.js",
  upkeep: "orchestrator/upkeep.js",
  factions: "orchestrator/factions.js",
  planner: "orchestrator/planner.js",
  buyAugs: "orchestrator/buyAugs.js",
}

export const BATCH_SCRIPT = "batch.js"
export const CONTRACT_SOLVER_SCRIPT = "contractSolver.js"
export const FORMULAS_PROGRAM = "Formulas.exe"

/**
 * Scripts that drive the player's activity themselves. While any of them runs, the work task is not
 * launched, so the orchestrator never fights a script the user started by hand.
 */
export const PLAYER_ACTIVITY_SCRIPTS: readonly string[] = [
  "autoInfiltration.js",
  "autoInfiltrationLight.js",
  "autoWorkFactions.js",
  "autoWorkMegacorps.js",
  "crime.js",
  "workout.js",
]

/** Default number of augmentations to have ready before the planner asks to buy. */
export const DEFAULT_MIN_AUGS_PER_INSTALL = 6

export interface TaskReport {
  /** `Date.now()` when the task wrote the report. */
  at: number
  /** Short status lines for the supervisor's tail. */
  lines: string[]
  /** Things the run did (purchases, joins, work changes); the supervisor keeps a rolling log. */
  events?: string[]
}

export interface RepTarget {
  faction: string
  augment: string
  requiredRep: number
}

export interface PlannerReport extends TaskReport {
  /** Faction rep goals, best first. The work task takes the first one that still needs rep. */
  repTargets: RepTarget[]
  /** Buy now: the buyAugs task should run. */
  buyNow: boolean
  /** A buy is close: upkeep stops spending large amounts on home upgrades. */
  saving: boolean
  /** World Daemon goal tree, already formatted. */
  goalLines: string[]
}

export interface WorkReport extends TaskReport {
  activity: string
}

export function reportPath(task: TaskId): string {
  return `orchestrator/data/${task}.txt`
}

export function writeReport(ns: NS, task: TaskId, report: TaskReport): void {
  ns.write(reportPath(task), JSON.stringify(report), "w")
}

/**
 * Empty every report. Files on home survive an augmentation install, so without this the first
 * ticks after a reset would act on the previous run's plan (a stale "buy now", old rep targets).
 */
export function clearReports(ns: NS): void {
  for (const task of Object.keys(TASK_SCRIPTS) as TaskId[]) ns.write(reportPath(task), "", "w")
}

export function readReport<T extends TaskReport>(ns: NS, task: TaskId): T | null {
  const raw = ns.read(reportPath(task))
  if (raw === "") return null
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}
