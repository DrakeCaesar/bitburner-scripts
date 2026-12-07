import type { NS } from "@ns"
import type { CombatGymSkill } from "../gymWorkout.js"
import {
  canSolveInfiltrationTask,
  createInfiltrationDomWindow,
  formatStateText,
  getMinigamePhaseKey,
  readInfiltrationDomState,
  updateInfiltrationDomView,
  type InfiltrationDomWindow,
} from "./infiltrationDom.js"
import { clearRememberedMines } from "./infiltrationMinesweeper.js"
import {
  pressInfiltrationKey,
  disableTrustedKeyInjection,
  restoreDocumentKeyboard,
  clearInfiltrationKeyHandler,
  isInfiltrationKeyInputReady,
  getInfiltrationKeyInputMode,
  describeInfiltrationKeyInput,
  INFILTRATION_KEY_DELAY_MS,
  syncTrustedKeyInjection,
} from "./infiltrationKeyInput.js"
import type { InfiltrationRunStatsTracker } from "./infiltrationRunStats.js"
import { formatSentKeySequence, formatSolverPreview, solveInfiltrationTask } from "./infiltrationSolvers.js"
import {
  clearInfiltrationRunOutcome,
  peekInfiltrationRunOutcome,
  setInfiltrationRunOutcome,
} from "./infiltrationRunState.js"
import {
  isInfiltrationActive,
  isOnAnyInfiltrationIntro,
  dismissInfiltrationFailureModal,
} from "./infiltrationNavigation.js"
import { domDocument } from "../domAccess.js"

export type InfiltrationVictoryRewardResult = { ok: boolean; detail: string }
export type InfiltrationTrainingLinesFn = (ns: NS, skill?: CombatGymSkill) => string[]
export type InfiltrationRunViewLinesFn = (ns: NS) => string[] | undefined
export type InfiltrationVictoryRewardFn = (ns: NS) => Promise<InfiltrationVictoryRewardResult>
export type InfiltrationVictoryScreenFn = () => boolean

/**
 * Floor for the solver tick interval. 0 = dispatch the next key as soon as the loop comes back
 * around; the only cost of waking later is latency, so raise this if the page stalls (4/8/16 ms)
 * — a sustained 0 ms `setTimeout` chain starves the game's render loop.
 */
const MIN_SOLVER_POLL_MS = 0
/** A missing key path would spin forever at 0 ms, so back off while it is unusable. */
const STALLED_POLL_MS = 100

export type InfiltrationSolverTickResult = "continue" | "cancelled" | "failed" | "victory"

interface SolveSession {
  phaseKey: string
  taskTitle: string
  pendingKeys: string[]
  sentKeys: string[]
  nextKeyIndex: number
}

export interface InfiltrationSolverOptions {
  showDomWindow?: boolean
  /** Task/solver debug in the overlay; off by default for run-stats-only view. */
  showMinigameInfo?: boolean
  /** When false, do not send keys; wait for minigames to fail on their own. */
  solveMinigames?: boolean
  collectVictoryReward?: InfiltrationVictoryRewardFn
  isVictoryScreen?: InfiltrationVictoryScreenFn
  formatTrainingLines?: InfiltrationTrainingLinesFn
  formatRunViewLines?: InfiltrationRunViewLinesFn
}

export interface InfiltrationSolverState {
  dom: InfiltrationDomWindow | null
  session: SolveSession | null
  wasActive: boolean
  /** Consecutive ticks with infiltration UI inactive after a prior active tick. */
  inactiveStreak: number
  /** Pending keys, but no key path (stage handler) is reachable: poll slowly instead of spinning. */
  keyInputStalled: boolean
  victoryHandled: boolean
  runStats: InfiltrationRunStatsTracker | null
  trainingSkill: CombatGymSkill | null
  showMinigameInfo: boolean
  solveMinigames: boolean
  collectVictoryReward?: InfiltrationVictoryRewardFn
  isVictoryScreen?: InfiltrationVictoryScreenFn
  formatTrainingLines?: InfiltrationTrainingLinesFn
  formatRunViewLines?: InfiltrationRunViewLinesFn
}

function describeSendState(
  phaseKey: string,
  session: SolveSession | null,
  canSolve: boolean,
  handlerMode: string
): string {
  if (!phaseKey) return "waiting for task"
  if (!canSolve) return "waiting for assignment"
  if (!session) return "waiting for solve"
  if (session.nextKeyIndex >= session.pendingKeys.length) return "done"
  const nextKey = formatSentKeySequence(session.taskTitle, [session.pendingKeys[session.nextKeyIndex]])
  if (handlerMode === "missing") {
    return `waiting for handler (${describeInfiltrationKeyInput()})`
  }
  return `next ${nextKey} (${handlerMode})`
}

function buildViewExtras(
  ns: NS,
  domState: ReturnType<typeof readInfiltrationDomState>,
  phaseKey: string,
  session: SolveSession | null,
  canSolve: boolean,
  solverState: InfiltrationSolverState
) {
  const handlerReady = isInfiltrationKeyInputReady()
  const handlerMode = getInfiltrationKeyInputMode()
  const pendingKeys = session?.pendingKeys ?? []
  const sentKeys = session?.sentKeys ?? []
  const showMinigameInfo = solverState.showMinigameInfo
  const trainingSkill = solverState.trainingSkill

  return {
    trainingViewLines: solverState.formatTrainingLines?.(ns, trainingSkill ?? undefined),
    runViewLines: solverState.formatRunViewLines?.(ns),
    showMinigameInfo,
    solverPreview:
      showMinigameInfo && phaseKey ? formatSolverPreview(domState.taskTitle, session?.pendingKeys ?? null) : undefined,
    sendStatus:
      showMinigameInfo && phaseKey
        ? {
            sentKeys,
            totalKeys: pendingKeys.length,
            handlerReady,
            handlerMode,
            handlerDetail: handlerReady ? undefined : describeInfiltrationKeyInput(),
            sendState: describeSendState(phaseKey, session, canSolve, handlerMode),
          }
        : undefined,
    formatSentKeys: showMinigameInfo ? (keys: string[]) => formatSentKeySequence(domState.taskTitle, keys) : undefined,
  }
}

export function refreshInfiltrationDomWindow(ns: NS, state: InfiltrationSolverState): void {
  if (!state.dom) return

  const domState = readInfiltrationDomState()
  const phaseKey = getMinigamePhaseKey(domState)
  updateInfiltrationDomView(
    state.dom.container,
    buildViewExtras(ns, domState, phaseKey, state.session, canSolveInfiltrationTask(domState), state)
  )
}

/** Same text the floating overlay shows, for the tail's Infiltration tab. */
export function formatInfiltrationViewText(ns: NS, state: InfiltrationSolverState): string {
  const domState = readInfiltrationDomState()
  const phaseKey = getMinigamePhaseKey(domState)
  const extras = buildViewExtras(ns, domState, phaseKey, state.session, canSolveInfiltrationTask(domState), state)
  return formatStateText(domState, extras)
}

function getWindowPosition(element: HTMLElement | null): { x: number; y: number } | null {
  if (!element) return null
  const style = getComputedStyle(element)
  const matrix = new DOMMatrix(style.transform)
  return { x: matrix.m41 || 0, y: matrix.m42 || 0 }
}

function getWindowCollapsedState(element: HTMLElement | null): boolean {
  if (!element) return false
  const contentArea = element.querySelector('[class*="MuiCollapse-root"]')
  if (!contentArea) return false
  return !contentArea.classList.contains("MuiCollapse-entered")
}

export function setupInfiltrationSolver(ns: NS, options: InfiltrationSolverOptions = {}): InfiltrationSolverState {
  const showDomWindow = options.showDomWindow ?? true
  const showMinigameInfo = options.showMinigameInfo ?? false
  const solveMinigames = options.solveMinigames ?? true
  disableTrustedKeyInjection()
  ns.atExit(() => disableTrustedKeyInjection())

  const scriptName = ns.getScriptName()
  for (const proc of ns.ps(ns.getHostname())) {
    if (proc.filename === scriptName && proc.pid !== ns.pid) {
      ns.kill(proc.pid)
    }
  }

  let domWindow: InfiltrationDomWindow | null = null
  if (showDomWindow) {
    const existingWindow = domDocument().querySelector("#infiltration-dom-window") as HTMLElement | null
    const position = getWindowPosition(existingWindow)
    const isCollapsed = getWindowCollapsedState(existingWindow)
    existingWindow?.remove()

    const primaryElement = domDocument().querySelector('[class*="css-"][class*="-primary"]') as HTMLElement | null
    let primaryColor = "#0f0"
    if (primaryElement) {
      primaryColor = getComputedStyle(primaryElement).color || primaryColor
    }

    domWindow = createInfiltrationDomWindow(primaryColor, position ?? undefined, isCollapsed, showMinigameInfo)
  }

  return {
    dom: domWindow,
    session: null,
    wasActive: false,
    inactiveStreak: 0,
    keyInputStalled: false,
    victoryHandled: false,
    runStats: null,
    trainingSkill: null,
    showMinigameInfo,
    solveMinigames,
    collectVictoryReward: options.collectVictoryReward,
    isVictoryScreen: options.isVictoryScreen,
    formatTrainingLines: options.formatTrainingLines,
    formatRunViewLines: options.formatRunViewLines,
  }
}

export function shutdownInfiltrationSolver(state: InfiltrationSolverState): void {
  clearInfiltrationKeyHandler()
  clearRememberedMines()
  state.dom?.panel.close()
  restoreDocumentKeyboard()
}

function resetSolverAfterRunFailure(state: InfiltrationSolverState): void {
  clearInfiltrationKeyHandler()
  clearRememberedMines()
  state.session = null
  state.wasActive = false
  state.inactiveStreak = 0
  state.keyInputStalled = false
  restoreDocumentKeyboard()
}

export async function tickInfiltrationSolver(
  ns: NS,
  state: InfiltrationSolverState
): Promise<InfiltrationSolverTickResult> {
  if (state.solveMinigames) {
    syncTrustedKeyInjection()
  } else {
    disableTrustedKeyInjection()
  }

  if (dismissInfiltrationFailureModal()) {
    resetSolverAfterRunFailure(state)
    ns.print("Infiltration failed; closed failure modal")
    return "failed"
  }

  if (state.isVictoryScreen?.()) {
    if (state.victoryHandled) {
      state.wasActive = false
      restoreDocumentKeyboard()
      return "victory"
    }

    if (!state.victoryHandled) {
      const reward = await state.collectVictoryReward?.(ns)
      if (reward?.ok) {
        state.victoryHandled = true
        state.wasActive = false
        setInfiltrationRunOutcome("victory")
        ns.print(`Victory reward: ${reward.detail}`)
        restoreDocumentKeyboard()
        return "victory"
      }
    }
    syncTrustedKeyInjection()
    return "continue"
  }
  state.victoryHandled = false

  const domState = readInfiltrationDomState()
  const phaseKey = getMinigamePhaseKey(domState)
  const canSolve = canSolveInfiltrationTask(domState)
  const infiltrationUiActive = domState.active || isInfiltrationActive() || isOnAnyInfiltrationIntro()

  if (state.wasActive && !infiltrationUiActive) {
    state.inactiveStreak++

    if (dismissInfiltrationFailureModal()) {
      resetSolverAfterRunFailure(state)
      ns.print("Infiltration failed; closed failure modal")
      return "failed"
    }

    if (state.inactiveStreak >= 4 && !state.isVictoryScreen?.() && peekInfiltrationRunOutcome() !== "victory") {
      if (dismissInfiltrationFailureModal()) {
        resetSolverAfterRunFailure(state)
        ns.print("Infiltration failed; closed failure modal")
        return "failed"
      }

      resetSolverAfterRunFailure(state)
      setInfiltrationRunOutcome("cancelled")
      ns.print("Infiltration cancelled.")
      return "cancelled"
    }
  } else {
    state.inactiveStreak = 0
    if (!state.wasActive && infiltrationUiActive) {
      clearInfiltrationRunOutcome()
    }
  }
  state.wasActive = infiltrationUiActive

  if (!state.solveMinigames) {
    state.session = null
  } else if (!phaseKey) {
    state.session = null
  } else if (!state.session || state.session.phaseKey !== phaseKey) {
    if (canSolve) {
      const solved = solveInfiltrationTask(domState.taskTitle, domState)
      if (solved?.length) {
        state.session = {
          phaseKey,
          taskTitle: domState.taskTitle,
          pendingKeys: solved,
          sentKeys: [],
          nextKeyIndex: 0,
        }
      } else {
        state.session = null
      }
    } else {
      state.session = null
    }
  }

  if (state.dom) {
    const viewExtras = buildViewExtras(ns, domState, phaseKey, state.session, canSolve, state)
    updateInfiltrationDomView(state.dom.container, viewExtras)
  }

  if (
    state.solveMinigames &&
    state.session &&
    phaseKey &&
    state.session.nextKeyIndex < state.session.pendingKeys.length
  ) {
    if (!isInfiltrationKeyInputReady()) {
      // Without a key path the keys never advance. Spinning at a 0 ms poll here is what makes the
      // game unresponsive, so flag the stall (the poll then backs off) and keep re-checking.
      state.keyInputStalled = true
      syncTrustedKeyInjection()
      return "continue"
    }
    state.keyInputStalled = false

    const key = state.session.pendingKeys[state.session.nextKeyIndex]
    if (pressInfiltrationKey(key)) {
      state.session.sentKeys.push(key)
      state.session.nextKeyIndex++
      state.keyInputStalled = false
    } else {
      // The key path exists but the dispatch did not land: back the poll off instead of retrying
      // in a hot loop.
      state.keyInputStalled = true
    }

    if (state.dom) {
      updateInfiltrationDomView(
        state.dom.container,
        buildViewExtras(ns, domState, phaseKey, state.session, canSolve, state)
      )
    }
  }

  if (state.solveMinigames) {
    syncTrustedKeyInjection()
  } else {
    disableTrustedKeyInjection()
  }
  return "continue"
}

export function getInfiltrationSolverPollMs(state: InfiltrationSolverState): number {
  // The one non-zero case: without a working key path nothing advances, so a 0 ms retry loop
  // would freeze the page instead of making progress.
  if (state.keyInputStalled) return STALLED_POLL_MS
  return Math.max(MIN_SOLVER_POLL_MS, INFILTRATION_KEY_DELAY_MS)
}
