import type { InfiltrationDomState } from "./infiltrationDom.js"
import { arrowsToKeyNames, isEnterTheCodeTask } from "./infiltrationArrowCode.js"
import { isPositiveBribeWord, isSaySomethingNiceTask } from "./infiltrationBribeWords.js"
import { isSlashTaskTitle } from "./infiltrationSlash.js"
import { isWireCutRuleText, isWireCuttingTask } from "./infiltrationWireCutting.js"
import { isMinesweeperTask } from "./infiltrationMinesweeper.js"

const BRACKET_CLOSERS: Record<string, string> = {
  "(": ")",
  "[": "]",
  "{": "}",
  "<": ">",
}

/** Return keypress sequence for the current minigame, or null if unsupported. */
export function solveInfiltrationTask(taskTitle: string, state: InfiltrationDomState): string[] | null {
  return solveInfiltrationTaskDetailed(taskTitle, state).keys
}

export interface InfiltrationSolveAttempt {
  keys: string[] | null
  /** Why no keys were produced; empty when `keys` is usable. */
  reason: string
}

/**
 * Same as `solveInfiltrationTask`, plus the reason a solve produced nothing — the failure the
 * dev console logs on. Waiting states (slash guarding, minesweeper flush, unfinished code entry)
 * are reported as such rather than as errors.
 */
export function solveInfiltrationTaskDetailed(
  taskTitle: string,
  state: InfiltrationDomState
): InfiltrationSolveAttempt {
  const keys = solveInfiltrationTaskKeys(taskTitle, state)
  if (keys && keys.length > 0) return { keys, reason: "" }
  return { keys: null, reason: describeInfiltrationSolveFailure(taskTitle, state) }
}

function solveInfiltrationTaskKeys(taskTitle: string, state: InfiltrationDomState): string[] | null {
  const assignment = state.assignmentLines.join("")

  switch (taskTitle) {
    case "Close the brackets":
      return solveCloseTheBrackets(assignment)

    case "Match the symbols!":
      return solveMatchTheSymbols(state)

    case "Type it backward":
    case "Type it":
      return solveTypeItBackward(assignment)

    case "Enter the Code!":
      return solveEnterTheCode(state)

    case "Slash the sentinel":
      return solveSlashTheSentinel(state)

    default:
      if (isSaySomethingNiceTask(taskTitle)) {
        return solveSaySomethingNice(state.assignmentLines[0] ?? "")
      }
      if (isEnterTheCodeTask(taskTitle)) {
        return solveEnterTheCode(state)
      }
      if (isSlashTaskTitle(taskTitle)) {
        return solveSlashTheSentinel(state)
      }
      if (isWireCuttingState(state, taskTitle)) {
        return solveWireCutting(state)
      }
      if (isMinesweeperTask(taskTitle)) {
        return solveMinesweeper(state)
      }
      return null
  }
}

/** Why `solveInfiltrationTaskKeys` produced nothing for this state. */
export function describeInfiltrationSolveFailure(taskTitle: string, state: InfiltrationDomState): string {
  const title = taskTitle.trim()

  switch (title) {
    case "Close the brackets":
      return state.assignmentLines.length > 0
        ? `no closer matched "${state.assignmentLines.join("")}"`
        : "assignment text empty"
    case "Match the symbols!":
      if (!state.symbolTargets?.length) return "no target symbols read"
      if (!state.symbolGrid?.length) return "grid not read"
      if (!symbolGridCols(state.symbolGrid.length)) return `grid is not square (${state.symbolGrid.length} cells)`
      return "target symbols not present in grid"
    case "Type it backward":
    case "Type it":
      return state.assignmentLines.length > 0 ? "solver produced no keys" : "assignment text empty"
    case "Enter the Code!":
      return state.codePendingArrows?.length || state.codePressArrow
        ? "arrow sequence unreadable"
        : "no arrow shown yet"
    case "Slash the sentinel":
      return `sentinel ${state.slashStatus ?? "unknown"} (need distracted)`
  }

  if (isSaySomethingNiceTask(title)) {
    return state.assignmentLines[0]?.trim() ? "solver produced no keys" : "bribe word not read"
  }
  if (isEnterTheCodeTask(title)) {
    return state.codePendingArrows?.length || state.codePressArrow ? "arrow sequence unreadable" : "no arrow shown yet"
  }
  if (isSlashTaskTitle(title)) {
    return `sentinel ${state.slashStatus ?? "unknown"} (need distracted)`
  }
  if (isWireCuttingState(state, title)) {
    return state.wireCutRemaining?.length ? "solver produced no keys" : "wire rules/wires not read"
  }
  if (isMinesweeperTask(title)) {
    if (state.minesPhase !== "mark") return `minesweeper phase "${state.minesPhase ?? "unknown"}" (need mark)`
    if (!state.mineRemaining?.length) return "no mines left to mark"
    if (!state.mineGridCols) return "grid columns not read"
    return "solver produced no keys"
  }
  return `unsupported task "${title || "(empty)"}"`
}

/** Navigate on a wrapping grid (matches MinesweeperModel cursor movement). */
function mineNavigationKeys(fromIndex: number, toIndex: number, cols: number): string[] {
  const rows = cols
  const fromRow = Math.floor(fromIndex / cols)
  const fromCol = fromIndex % cols
  const toRow = Math.floor(toIndex / cols)
  const toCol = toIndex % cols

  let rowDelta = toRow - fromRow
  if (Math.abs(rowDelta) > rows / 2) {
    rowDelta = rowDelta > 0 ? rowDelta - rows : rowDelta + rows
  }

  let colDelta = toCol - fromCol
  if (Math.abs(colDelta) > cols / 2) {
    colDelta = colDelta > 0 ? colDelta - cols : colDelta + cols
  }

  const keys: string[] = []
  for (let i = 0; i < Math.abs(rowDelta); i++) {
    keys.push(rowDelta > 0 ? "ArrowDown" : "ArrowUp")
  }
  for (let i = 0; i < Math.abs(colDelta); i++) {
    keys.push(colDelta > 0 ? "ArrowRight" : "ArrowLeft")
  }
  return keys
}

/** Navigate to every remaining mine and mark each with space. */
function solveMinesweeper(state: InfiltrationDomState): string[] | null {
  if (state.minesPhase !== "mark") return null
  if (!state.mineRemaining?.length) return null

  const cols = state.mineGridCols
  if (!cols) return null

  let cursor = state.mineCursorIndex ?? 0
  const keys: string[] = []

  for (const target of state.mineRemaining) {
    keys.push(...mineNavigationKeys(cursor, target, cols))
    keys.push(" ")
    cursor = target
  }

  return keys
}

function isWireCuttingState(state: InfiltrationDomState, taskTitle: string): boolean {
  if (isWireCuttingTask(taskTitle)) return true
  return state.assignmentLines.some((line) => isWireCutRuleText(line))
}

/** Press number keys for wires matching all rules. */
function solveWireCutting(state: InfiltrationDomState): string[] | null {
  if (!state.wireCutRemaining?.length) return null
  return state.wireCutRemaining.map(String)
}

/** Press space when the sentinel is distracted. */
function solveSlashTheSentinel(state: InfiltrationDomState): string[] | null {
  if (state.slashStatus !== "distracted") return null
  return [" "]
}

/** Type pending arrows; one key without Trickery of Hermes, full remainder when sequence is visible. */
function solveEnterTheCode(state: InfiltrationDomState): string[] | null {
  const pending = state.codePendingArrows
  if (pending?.length) {
    return arrowsToKeyNames(pending)
  }
  if (!state.codePressArrow) return null
  return arrowsToKeyNames([state.codePressArrow])
}

/** Scroll up until a positive word is shown, then confirm with space. One key per solve pass. */
function solveSaySomethingNice(currentWord: string): string[] | null {
  const word = currentWord.trim().toLowerCase()
  if (!word) return null
  if (isPositiveBribeWord(word)) return [" "]
  return ["ArrowUp"]
}

/** Enter matching closers for each opener, right to left. */
function solveCloseTheBrackets(openers: string): string[] {
  const keys: string[] = []

  for (let i = openers.length - 1; i >= 0; i--) {
    const closer = BRACKET_CLOSERS[openers[i]]
    if (closer) {
      keys.push(closer)
    }
  }

  return keys
}

/** Type the answer left to right. The UI mirrors it with scaleX(-1) but the model expects forward text. */
function solveTypeItBackward(text: string): string[] | null {
  if (!text) return null
  return [...text]
}

function symbolGridCols(cellCount: number): number | null {
  const cols = Math.round(Math.sqrt(cellCount))
  if (cols <= 0 || cols * cols !== cellCount) return null
  return cols
}

/** Move cursor to each target cell in order, then confirm with space. */
function solveMatchTheSymbols(state: InfiltrationDomState): string[] | null {
  const { symbolTargets, symbolGrid, symbolCursorIndex } = state
  if (!symbolTargets?.length || !symbolGrid?.length) return null

  const cols = symbolGridCols(symbolGrid.length)
  if (!cols) return null

  const keys: string[] = []
  let pos = symbolCursorIndex ?? 0

  for (const target of symbolTargets) {
    const targetIndex = symbolGrid.findIndex((cell) => cell === target)
    if (targetIndex < 0) continue

    keys.push(...navigationKeys(pos, targetIndex, cols))
    keys.push(" ")
    pos = targetIndex
  }

  return keys.length > 0 ? keys : null
}

function navigationKeys(fromIndex: number, toIndex: number, cols: number): string[] {
  const fromRow = Math.floor(fromIndex / cols)
  const fromCol = fromIndex % cols
  const toRow = Math.floor(toIndex / cols)
  const toCol = toIndex % cols
  const keys: string[] = []

  const rowDelta = toRow - fromRow
  const colDelta = toCol - fromCol

  for (let i = 0; i < Math.abs(rowDelta); i++) {
    keys.push(rowDelta > 0 ? "ArrowDown" : "ArrowUp")
  }
  for (let i = 0; i < Math.abs(colDelta); i++) {
    keys.push(colDelta > 0 ? "ArrowRight" : "ArrowLeft")
  }

  return keys
}

function abbreviateKey(key: string): string {
  switch (key) {
    case "ArrowUp":
      return "^"
    case "ArrowDown":
      return "v"
    case "ArrowLeft":
      return "<"
    case "ArrowRight":
      return ">"
    case " ":
      return "_"
    default:
      return key
  }
}

function formatKeySequence(taskTitle: string, keys: string[]): string {
  if (taskTitle === "Match the symbols!" || taskTitle.includes("Match the symbols")) {
    return keys.map(abbreviateKey).join("")
  }
  if (isSaySomethingNiceTask(taskTitle)) {
    return keys.map(abbreviateKey).join("")
  }
  if (isEnterTheCodeTask(taskTitle)) {
    return keys.map(abbreviateKey).join("")
  }
  if (isSlashTaskTitle(taskTitle)) {
    return keys.map(abbreviateKey).join("")
  }
  if (isWireCuttingTask(taskTitle)) {
    return keys.join("")
  }
  if (isMinesweeperTask(taskTitle)) {
    return keys.map(abbreviateKey).join("")
  }
  return keys.join("")
}

export function formatSentKeySequence(taskTitle: string, keys: string[]): string {
  return formatKeySequence(taskTitle, keys)
}

/** Human-readable preview of the planned key sequence. */
export function formatSolverPreview(taskTitle: string, keys: string[] | null): string {
  if (keys === null) {
    return "Solver: (unsupported task)"
  }
  if (keys.length === 0) {
    return "Solver: (no keys)"
  }

  if (taskTitle === "Match the symbols!") {
    return `Solver: ${formatKeySequence(taskTitle, keys)} (${keys.length} keys)`
  }

  if (isSaySomethingNiceTask(taskTitle)) {
    const action = keys[0] === " " ? "confirm" : "scroll up"
    return `Solver: ${action} (${formatKeySequence(taskTitle, keys)})`
  }

  if (isEnterTheCodeTask(taskTitle)) {
    return `Solver: ${formatKeySequence(taskTitle, keys)} (${keys.length} keys)`
  }

  if (isSlashTaskTitle(taskTitle)) {
    return `Solver: attack (${formatKeySequence(taskTitle, keys)})`
  }

  if (isWireCuttingTask(taskTitle)) {
    return `Solver: ${formatKeySequence(taskTitle, keys)} (${keys.length} wires)`
  }

  if (isMinesweeperTask(taskTitle)) {
    const mineCount = keys.filter((key) => key === " ").length
    return `Solver: ${formatKeySequence(taskTitle, keys)} (${mineCount} mines, ${keys.length} keys)`
  }

  return `Solver: ${formatKeySequence(taskTitle, keys)}`
}
