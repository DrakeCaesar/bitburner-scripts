/**
 * KingOfTheHill test harness (bitburner-src game model + assignment generation).
 * Solver logic is imported from src/dnet/solvers/kingOfTheHill/ (in-game source).
 *
 * Source for this module. Rebuild bundle before sim or viz:
 *   pnpm run test:koth:bundle
 *
 * Sim:  pnpm run test:koth
 * Viz:  pnpm run tools  ->  http://localhost:8123/  (index.html at the repo root)
 */

import {
  KOTH_GAUSS_WIDTH_LENGTH_OFFSET,
  KOTH_GAUSS_WIDTH_PLUS,
  KOTH_HILL_DIFFICULTY_CAP,
  KOTH_HILL_DIFFICULTY_DIVISOR,
  KOTH_HILL_SPACING_WIDTHS,
  KOTH_PEAK_HEIGHT,
  buildSolverContext,
  kingOfTheHillGaussianWidth,
  kingOfTheHillHillCount,
  parseKingOfTheHillAltitude,
  runSolverImproved as runSolverImprovedWithAuth,
  runUntilNextProbe,
  type LadderSnipeTuning,
} from "../../src/dnet/solvers/kingOfTheHill/solverCore.js"

export type { LadderSnipeTuning }
export { TUNED_LADDER_SNIPE_DIFF60 } from "../../src/dnet/solvers/kingOfTheHill/solverCore.js"

export { kingOfTheHillGaussianWidth, kingOfTheHillHillCount, KOTH_PEAK_HEIGHT, KOTH_HILL_SPACING_WIDTHS }

export const NUMBERS = "0123456789"
export const MAX_PASSWORD_LENGTH = 50
export const DEFAULT_DIFFICULTY = 60
export const DEFAULT_COUNT = 10
export const DEFAULT_SEED = 0x4b6f7468 // "Koth"
export const KING_MAIN_PEAK_ALTITUDE = 7500

export const KOTH_NEAR_ZONE_FRACTION = 0.03
export const KOTH_LOCATION_JITTER_SCALE = 0.2
export const KOTH_LOCATION_JITTER_BASE = 0.9
export const KOTH_HEIGHT_OFFSET_BASE = 2600
export const KOTH_HEIGHT_JITTER_SCALE = 0.1
export const KOTH_HEIGHT_JITTER_BASE = 0.95

export const ASSIGNMENT_PASSWORD_LENGTH_DIVISOR = 6
export const ASSIGNMENT_PASSWORD_LENGTH_CAP = 10
export const ASSIGNMENT_SEED_STRIDE = 9973
export const ASSIGNMENT_MAX_SAFE_PASSWORD_DIGITS = 15

export const PROFILE_DEFAULT_POINT_COUNT = 800

export interface KingOfTheHillAssignment {
  difficulty: number
  password: string
  passwordLength: number
  modelId: string
  staticPasswordHint: string
}

export interface KingOfTheHillServer {
  password: string
  difficulty: number
}

export interface SolverProbe {
  x: number
  alt: number
}

export interface SolverResult {
  guesses: number
  solved: boolean
  bestVal: number
  bestAlt: number | null
  probes?: SolverProbe[]
}

class WHRNG {
  s1: number
  s2: number
  s3: number

  constructor(totalPlaytime: number) {
    const v = (totalPlaytime / 1000) % 30000
    this.s1 = v
    this.s2 = v
    this.s3 = v
  }

  step(): void {
    this.s1 = (171 * this.s1) % 30269
    this.s2 = (172 * this.s2) % 30307
    this.s3 = (170 * this.s3) % 30323
  }

  random(): number {
    this.step()
    return (this.s1 / 30269.0 + this.s2 / 30307.0 + this.s3 / 30323.0) % 1.0
  }
}

function getAltitudeGivenHillSpecs(x: number, location: number, height: number, width: number): number {
  return height * Math.exp(((x - location) ** 2 / width ** 2) * -1)
}

/** Same as getKingOfTheHillAltitude(server, attemptedPassword) in bitburner-src. */
export function getKingOfTheHillAltitude(server: KingOfTheHillServer, attemptedPassword: string): number {
  const password = Number(server.password)
  const x = Number(attemptedPassword)
  const rng = new WHRNG(password)
  const hillCount =
    Math.min(Math.floor(server.difficulty / KOTH_HILL_DIFFICULTY_DIVISOR), KOTH_HILL_DIFFICULTY_CAP) * 2 + 1
  const passwordHillIndex = Math.floor(rng.random() * (hillCount - 2)) + 1
  const width = 10 ** Math.max(server.password.length - KOTH_GAUSS_WIDTH_LENGTH_OFFSET, 0) + KOTH_GAUSS_WIDTH_PLUS

  if (password !== 0 && Math.abs((x - password) / password) < KOTH_NEAR_ZONE_FRACTION) {
    return getAltitudeGivenHillSpecs(x, password, KOTH_PEAK_HEIGHT, width)
  }

  let altitude = 0
  for (let i = 0; i < hillCount; i++) {
    const locationOffset =
      (i - passwordHillIndex) *
      width *
      KOTH_HILL_SPACING_WIDTHS *
      (rng.random() * KOTH_LOCATION_JITTER_SCALE + KOTH_LOCATION_JITTER_BASE)
    const heightOffset =
      Math.abs((i - passwordHillIndex) * KOTH_HEIGHT_OFFSET_BASE) *
      (rng.random() * KOTH_HEIGHT_JITTER_SCALE + KOTH_HEIGHT_JITTER_BASE)
    altitude += getAltitudeGivenHillSpecs(x, password + locationOffset, KOTH_PEAK_HEIGHT - heightOffset, width)
  }

  return altitude
}

export function authKingOfTheHill(server: KingOfTheHillServer, attemptedPassword: string) {
  if (server.password === attemptedPassword) {
    return { success: true as const }
  }
  const altitude = getKingOfTheHillAltitude(server, attemptedPassword)
  const message = `current altitude: ${altitude.toFixed(5)} m; highest peak: ${KOTH_PEAK_HEIGHT.toLocaleString()} m`
  return { success: false as const, feedback: `${altitude}`, message }
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

export function getPasswordSeeded(length: number, rng: () => number, allowLetters = false): string {
  const characters = NUMBERS + (allowLetters ? "" : "")
  let password = ""
  const cappedLength = clampNumber(length, 1, MAX_PASSWORD_LENGTH)
  for (let i = 0; i < cappedLength; i++) {
    password += characters[Math.floor(rng() * characters.length)]
  }
  if (!allowLetters && Number(password) > Number.MAX_SAFE_INTEGER) {
    password = password.slice(0, ASSIGNMENT_MAX_SAFE_PASSWORD_DIGITS)
  }
  if (!allowLetters) {
    return Number(password).toString()
  }
  return password
}

export function buildAssignment(difficulty: number, rng: () => number): KingOfTheHillAssignment {
  // The game passes `min(1 + difficulty / 6, 10)` to getPassword, whose digit loop is
  // `for (i = 0; i < length; i++)` — so a fractional length runs one more time than it says
  // (ceil), e.g. difficulty 7 makes three digits, not two.
  const passwordLength = Math.min(
    Math.ceil(1 + difficulty / ASSIGNMENT_PASSWORD_LENGTH_DIVISOR),
    ASSIGNMENT_PASSWORD_LENGTH_CAP
  )
  const password = getPasswordSeeded(passwordLength, rng, false)
  return {
    difficulty,
    password,
    passwordLength: password.length,
    modelId: "globalMaxima",
    staticPasswordHint: "Ascend the highest mountain!",
  }
}

export function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function assignmentNumericRange(assignment: Pick<KingOfTheHillAssignment, "passwordLength">) {
  let min = 10 ** (assignment.passwordLength - 1)
  const max = 10 ** assignment.passwordLength - 1
  if (assignment.passwordLength === 1) min = 0
  return { min, max }
}

export function toServer(assignment: Pick<KingOfTheHillAssignment, "password" | "difficulty">): KingOfTheHillServer {
  return { password: assignment.password, difficulty: assignment.difficulty }
}

export function sampleAltitudeProfile(
  assignment: KingOfTheHillAssignment,
  options: { pointCount?: number; from?: number; to?: number } = {}
) {
  const pointCount = options.pointCount ?? PROFILE_DEFAULT_POINT_COUNT
  const password = Number(assignment.password)
  const { min, max } = assignmentNumericRange(assignment)
  const server = toServer(assignment)
  // The game answers for any number, and the solver probes outside the numeric range (its
  // left-tail hunt reads below `min`, even below zero), so the profile can be asked to cover that.
  const start = Math.min(min, Math.floor(options.from ?? min))
  const end = Math.max(max, Math.ceil(options.to ?? max))
  const nearLo = Math.max(min, Math.ceil(password * (1 - KOTH_NEAR_ZONE_FRACTION)))
  const nearHi = Math.min(max, Math.floor(password * (1 + KOTH_NEAR_ZONE_FRACTION)))

  const step = Math.max(1, Math.ceil((end - start) / pointCount))
  const nearStep = Math.max(1, Math.ceil(kingOfTheHillGaussianWidth(assignment.passwordLength) / 12))
  const pointByX = new Map<number, { x: number; altitude: number; nearZone: boolean }>()

  function addPoint(x: number) {
    const xi = Math.round(x)
    if (xi < start || xi > end) return
    pointByX.set(xi, {
      x: xi,
      altitude: getKingOfTheHillAltitude(server, String(xi)),
      nearZone: password !== 0 && Math.abs((xi - password) / password) < KOTH_NEAR_ZONE_FRACTION,
    })
  }

  for (let x = start; x <= end; x += step) addPoint(x)
  addPoint(end)

  for (let x = nearLo; x <= nearHi; x += nearStep) addPoint(x)
  for (const x of [nearLo, nearHi, password]) addPoint(x)

  const points = [...pointByX.values()].sort((a, b) => a.x - b.x)

  return { points, password, min, max, start, end, nearLo, nearHi }
}

export function generateAssignmentAt(
  seed: number,
  index: number,
  difficulty: number
): { index: number; assignment: KingOfTheHillAssignment } {
  const i = index - 1
  const rng = mulberry32((seed + i * ASSIGNMENT_SEED_STRIDE) >>> 0)
  return { index, assignment: buildAssignment(difficulty, rng) }
}

export function generateAssignments(seed: number, count: number, difficulty: number) {
  const rows: { index: number; assignment: KingOfTheHillAssignment }[] = []
  for (let i = 0; i < count; i++) {
    rows.push(generateAssignmentAt(seed, i + 1, difficulty))
  }
  return rows
}

export function runSolver(
  assignment: KingOfTheHillAssignment,
  options: { returnSamples?: boolean; tuning?: LadderSnipeTuning } = {}
): SolverResult {
  const server = toServer(assignment)
  const raw = runSolverImprovedWithAuth(assignment, {
    auth: (guess) => authKingOfTheHill(server, guess),
    returnSamples: options.returnSamples === true,
    tuning: options.tuning,
  })
  const result: SolverResult = {
    guesses: raw.guesses,
    solved: raw.solved,
    bestVal: raw.bestVal,
    bestAlt: Number.isFinite(raw.bestAlt) ? raw.bestAlt : null,
  }
  if (options.returnSamples && raw.samples) {
    result.probes = [...raw.samples.entries()].map(([x, alt]) => ({ x, alt }))
  }
  return result
}

/**
 * The same solve the way the game runs it: one probe per call, the solver replayed from the stored
 * samples each time (solverModule.ts). Must take the same probes in the same order as runSolver.
 */
export function runSolverStepwise(assignment: KingOfTheHillAssignment): SolverResult {
  const server = toServer(assignment)
  const ctx = buildSolverContext(assignment)
  const samples = new Map<number, number>()
  const probes: SolverProbe[] = []
  let solved = false
  for (;;) {
    const next = runUntilNextProbe(samples, ctx)
    if (next.type === "done") break
    const result = authKingOfTheHill(server, String(next.x))
    if (result.success) {
      probes.push({ x: next.x, alt: Infinity })
      solved = true
      break
    }
    const alt = parseKingOfTheHillAltitude(result.feedback, result.message)
    if (alt === null) break
    samples.set(next.x, alt)
    probes.push({ x: next.x, alt })
  }
  let best: SolverProbe | null = null
  for (const probe of probes) {
    if (best === null || probe.alt > best.alt) best = probe
  }
  return { guesses: probes.length, solved, bestVal: best?.x ?? ctx.min, bestAlt: best?.alt ?? null, probes }
}
