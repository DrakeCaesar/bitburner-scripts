import type { ServerDetails } from "../types.js"

export interface SolverState {
  type: string
}

export interface GuessRequest {
  guess: string
  detail: string | null
}

export interface GuessResult {
  success: boolean
  feedback?: string
  message?: string
  /** Response code of the auth call when known: 401 means the server judged the guess wrong. */
  code?: number
}

export interface SolverContext {
  target: string
  details: ServerDetails
  /** Labyrinth explorers: game tracks maze position per worker PID. */
  workerHost?: string
}

export interface SolverModule<S extends SolverState = SolverState> {
  init(details: ServerDetails): S
  nextGuess(state: S, ctx: SolverContext): GuessRequest | null
  applyResult(state: S, guess: string, result: GuessResult, ctx?: SolverContext): S
  applyHeartbleed?(state: S, logs: string[]): S
  /**
   * The guess `nextGuess` last returned will never produce a result (its worker dropped, or the
   * attempt was not judged). Solvers that hold a "guess in flight" flag must clear it here,
   * otherwise they report themselves finished and the target is dropped as exhausted.
   */
  abandonGuess?(state: S): S
}

export function solverStateId(state: SolverState): string {
  return state.type
}
