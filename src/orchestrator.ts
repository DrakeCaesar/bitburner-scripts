import { NS } from "@ns"
import { EarlyFarm } from "./libraries/orchestrator/earlyFarm.js"
import {
  BATCH_SCRIPT,
  clearReports,
  CONTRACT_SOLVER_SCRIPT,
  DEFAULT_MIN_AUGS_PER_INSTALL,
  FORMULAS_PROGRAM,
  PLAYER_ACTIVITY_SCRIPTS,
  readReport,
  TASK_SCRIPTS,
  type PlannerReport,
  type TaskId,
  type TaskReport,
  type WorkReport,
} from "./libraries/orchestrator/state.js"
import { createTailLog, openTailLog } from "./libraries/scriptLogUiLayout.js"

/**
 * Top-level automation for a BitNode run; also the callback after an augmentation install.
 *
 * The supervisor makes no Singularity calls of its own, so it stays a few GB. It:
 * - keeps a money engine going: batch.js once Formulas.exe exists and home has room for it next to
 *   the tasks, the early farm (libraries/orchestrator/earlyFarm.ts) until then;
 * - launches the task scripts in orchestrator/ on a schedule when home has RAM free. Each does one
 *   job and exits, writing a report to orchestrator/data/ (libraries/orchestrator/state.ts):
 *     work     - faction work for the next augmentation, otherwise crime for money
 *     upkeep   - TOR, port openers, Formulas.exe, nuke + faction backdoors, home RAM and cores
 *     factions - join invitations that still have augmentations for us
 *     planner  - augmentation plan, rep targets, World Daemon goal tree
 *     buyAugs  - buy the plan and ask before installing (only when the planner says so)
 * - runs contractSolver.js every few minutes;
 * - shows everything in one tail window.
 *
 * Flags:
 *   --no-work      leave the player's activity alone
 *   --no-batch     keep the early farm and never start batch.js
 *   --min-augs N   augmentations to gather before buying (default DEFAULT_MIN_AUGS_PER_INSTALL)
 */

const TICK_MS = 1_000
const ENGINE_INTERVAL_MS = 10_000
const CONTRACT_INTERVAL_MS = 10 * 60_000
const EVENT_LOG_SIZE = 12

const SCHEDULE: ReadonlyArray<{ id: TaskId; intervalMs: number }> = [
  { id: "work", intervalMs: 5_000 },
  { id: "upkeep", intervalMs: 10_000 },
  { id: "factions", intervalMs: 15_000 },
  { id: "planner", intervalMs: 20_000 },
]
/** Tasks the home reserve is sized for. buyAugs runs rarely and waits for RAM like the rest. */
const ROUTINE_TASKS: readonly TaskId[] = SCHEDULE.map((entry) => entry.id)

const TASK_LABELS: Readonly<Record<TaskId, string>> = {
  work: "Work",
  upkeep: "Upkeep",
  factions: "Factions",
  planner: "Plan",
  buyAugs: "Buy",
}

interface TaskRun {
  startedAt: number
  /** Why the last launch attempt did not happen, or "" after a launch. */
  blocked: string
}

class Supervisor {
  private readonly runs = new Map<TaskId, TaskRun>()
  private readonly farm = new EarlyFarm()
  private readonly events: string[] = []
  private readonly seenReports = new Map<TaskId, number>()
  private engineLine = "starting"
  private engineCheckAt = 0
  private contractsAt = 0
  private buyLaunchedAt = 0

  constructor(
    private readonly ns: NS,
    private readonly options: { noWork: boolean; noBatch: boolean; minAugs: number }
  ) {}

  private homeFree(): number {
    return this.ns.getServerMaxRam("home") - this.ns.getServerUsedRam("home")
  }

  /** RAM to keep free on home for the routine tasks (the largest one). */
  private taskReserve(): number {
    return Math.max(0, ...ROUTINE_TASKS.map((id) => this.ns.getScriptRam(TASK_SCRIPTS[id], "home")))
  }

  /** By name, not pid: a task left over from a previous supervisor instance counts too. */
  private isRunning(id: TaskId): boolean {
    return this.ns.scriptRunning(TASK_SCRIPTS[id], "home")
  }

  private launch(id: TaskId, ...args: Array<string | number>): boolean {
    const ns = this.ns
    const script = TASK_SCRIPTS[id]
    const taskRun = this.runs.get(id) ?? { startedAt: 0, blocked: "" }
    this.runs.set(id, taskRun)

    const ram = ns.getScriptRam(script, "home")
    if (ram === 0) {
      taskRun.blocked = "script missing on home"
      return false
    }
    if (this.homeFree() < ram) {
      taskRun.blocked = `needs ${ns.format.ram(ram)} free on home`
      return false
    }
    const pid = ns.exec(script, "home", { threads: 1, temporary: true }, ...args)
    if (pid === 0) {
      taskRun.blocked = "exec failed"
      return false
    }
    taskRun.startedAt = Date.now()
    taskRun.blocked = ""
    return true
  }

  private runSchedule(now: number): void {
    const activityScript = PLAYER_ACTIVITY_SCRIPTS.find((script) => this.ns.scriptRunning(script, "home"))
    for (const { id, intervalMs } of SCHEDULE) {
      if (id === "work" && (this.options.noWork || activityScript != null)) {
        const taskRun = this.runs.get(id) ?? { startedAt: 0, blocked: "" }
        taskRun.blocked = this.options.noWork ? "disabled (--no-work)" : `${activityScript} is running`
        this.runs.set(id, taskRun)
        continue
      }
      if (this.isRunning(id)) continue
      const last = this.runs.get(id)?.startedAt ?? 0
      if (now - last < intervalMs) continue
      this.launch(id, ...(id === "planner" ? [this.options.minAugs] : []))
    }

    // Buy only on a planner report written after the last buy started, so a stale "buy now" (from
    // before the money was spent) never launches a second round.
    const planner = readReport<PlannerReport>(this.ns, "planner")
    if (planner?.buyNow && planner.at > this.buyLaunchedAt && !this.isRunning("buyAugs")) {
      this.makeRoomForBuy()
      if (this.launch("buyAugs")) this.buyLaunchedAt = Date.now()
    }
  }

  /**
   * buyAugs is the largest task and can miss beside batch.js on a 64 GB home. Buying usually comes
   * right before an install, which resets the batcher's income anyway, so batch.js is stopped to make
   * room; the money engine starts it again once the purchase is over.
   */
  private makeRoomForBuy(): void {
    const ns = this.ns
    const buyRam = ns.getScriptRam(TASK_SCRIPTS.buyAugs, "home")
    if (this.homeFree() >= buyRam || !ns.scriptRunning(BATCH_SCRIPT, "home")) return
    if (this.homeFree() + ns.getScriptRam(BATCH_SCRIPT, "home") < buyRam) return
    ns.scriptKill(BATCH_SCRIPT, "home")
    this.pushEvent("Stopped batch.js to make room for buying augmentations")
  }

  private runMoneyEngine(): void {
    const ns = this.ns
    if (ns.scriptRunning(BATCH_SCRIPT, "home")) {
      if (this.farm.status().target != null) this.farm.stop(ns)
      this.engineLine = "batch.js running"
      return
    }

    const reserve = this.taskReserve()
    const batchRam = ns.getScriptRam(BATCH_SCRIPT, "home")
    const ownRam = ns.getScriptRam(ns.getScriptName(), "home")
    const homeMax = ns.getServerMaxRam("home")
    const hasFormulas = ns.fileExists(FORMULAS_PROGRAM, "home")
    const fits = batchRam > 0 && homeMax - ownRam - reserve >= batchRam

    if (!this.options.noBatch && hasFormulas && fits) {
      // The farm is done either way; if a task holds the RAM right now, try again next engine tick
      // rather than redeploying the farm in between.
      this.farm.stop(ns)
      if (this.homeFree() >= batchRam && ns.exec(BATCH_SCRIPT, "home", 1) !== 0) {
        this.pushEvent("Started batch.js")
        this.engineLine = "batch.js running"
      } else {
        this.engineLine = `starting batch.js: waiting for ${ns.format.ram(batchRam)} free on home`
      }
      return
    }

    const waitingFor = this.options.noBatch
      ? "--no-batch"
      : !hasFormulas
        ? FORMULAS_PROGRAM
        : `home RAM >= ${ns.format.ram(ownRam + reserve + batchRam)}`
    const farm = this.farm.tick(ns, reserve)
    this.engineLine =
      farm.target == null
        ? `early farm: no target yet (batch waits for ${waitingFor})`
        : `early farm: ${farm.target}, ${farm.threads} threads on ${farm.hosts} hosts (batch waits for ${waitingFor})`
  }

  private runContracts(now: number): void {
    if (now < this.contractsAt) return
    const ns = this.ns
    if (ns.scriptRunning(CONTRACT_SOLVER_SCRIPT, "home")) return
    const ram = ns.getScriptRam(CONTRACT_SOLVER_SCRIPT, "home")
    if (ram === 0 || this.homeFree() < ram) return
    if (ns.exec(CONTRACT_SOLVER_SCRIPT, "home", { threads: 1, temporary: true }, "solve", "quiet") !== 0) {
      this.contractsAt = now + CONTRACT_INTERVAL_MS
    }
  }

  private pushEvent(event: string): void {
    const time = new Date().toLocaleTimeString()
    this.events.unshift(`${time} ${event}`)
    this.events.length = Math.min(this.events.length, EVENT_LOG_SIZE)
  }

  private collectEvents(): void {
    for (const id of Object.keys(TASK_SCRIPTS) as TaskId[]) {
      const report = readReport<TaskReport>(this.ns, id)
      if (report == null || report.at === this.seenReports.get(id)) continue
      this.seenReports.set(id, report.at)
      for (const event of report.events ?? []) this.pushEvent(event)
    }
  }

  async tick(): Promise<void> {
    const now = Date.now()
    if (now >= this.engineCheckAt) {
      this.runMoneyEngine()
      this.engineCheckAt = now + ENGINE_INTERVAL_MS
    }
    this.runSchedule(now)
    this.runContracts(now)
    this.collectEvents()
    await this.render()
  }

  private taskState(id: TaskId): string {
    if (this.isRunning(id)) return "running"
    const taskRun = this.runs.get(id)
    if (taskRun?.blocked) return taskRun.blocked
    if (taskRun == null || taskRun.startedAt === 0) return "not started yet"
    return `ran ${Math.round((Date.now() - taskRun.startedAt) / 1000)}s ago`
  }

  private async render(): Promise<void> {
    const ns = this.ns
    const log = createTailLog()
    const work = readReport<WorkReport>(ns, "work")
    const planner = readReport<PlannerReport>(ns, "planner")

    log.text(
      `Money $${ns.format.number(ns.getServerMoneyAvailable("home"))}   Hack ${ns.getHackingLevel()}   ` +
        `Home ${ns.format.ram(ns.getServerMaxRam("home"))} (${ns.format.ram(this.homeFree())} free)`
    )
    log.text(`Money engine: ${this.engineLine}`)
    log.text(`Player: ${this.options.noWork ? "not managed (--no-work)" : (work?.activity ?? "-")}`)

    log.section("Tasks")
    for (const id of Object.keys(TASK_SCRIPTS) as TaskId[]) {
      log.text(`${TASK_LABELS[id].padEnd(9)} ${this.taskState(id)}`)
    }

    const sections: Array<[string, TaskId]> = [
      ["Augmentations", "planner"],
      ["Player work", "work"],
      ["Upkeep", "upkeep"],
      ["Factions", "factions"],
      ["Purchase", "buyAugs"],
    ]
    for (const [title, id] of sections) {
      const report = id === "planner" ? planner : readReport<TaskReport>(ns, id)
      if (report == null || report.lines.length === 0) continue
      log.section(title)
      for (const line of report.lines) log.text(line)
    }

    if (planner != null && planner.goalLines.length > 0) {
      log.section("Goal")
      for (const line of planner.goalLines) log.text(line)
    }

    if (this.events.length > 0) {
      log.section("Recent")
      for (const event of this.events) log.text(event)
    }

    await log.render(ns)
  }
}

function killOtherInstances(ns: NS): void {
  const script = ns.getScriptName()
  for (const proc of ns.ps("home")) {
    if (proc.filename === script && proc.pid !== ns.pid) ns.kill(proc.pid)
  }
}

export async function main(ns: NS): Promise<void> {
  ns.disableLog("ALL")
  const flags = ns.flags([
    ["no-work", false],
    ["no-batch", false],
    ["min-augs", DEFAULT_MIN_AUGS_PER_INSTALL],
  ])
  killOtherInstances(ns)
  clearReports(ns)
  openTailLog(ns, "Orchestrator")

  const supervisor = new Supervisor(ns, {
    noWork: flags["no-work"] === true,
    noBatch: flags["no-batch"] === true,
    minAugs: Number(flags["min-augs"]) || DEFAULT_MIN_AUGS_PER_INSTALL,
  })

  while (true) {
    await supervisor.tick()
    await ns.sleep(TICK_MS)
  }
}
