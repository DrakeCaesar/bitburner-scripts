/**
 * What the market leaks when there is no 4S data, derived instead of estimated.
 *
 * `processStockPrices` (bitburner-src `src/StockMarket/StockMarket.ts`) does two things a price
 * feed can be made to give up:
 *
 * 1. **The move size is shared.** One `v` is drawn for the whole market and each company moves by
 *    `av = v * mv / 100`, up as `x * (1 + av)` and down as `x / (1 + av)`. So
 *    `expm1(|log(p_t / p_t-1)|)` is exactly `av`, and the ratio of two companies' moves is exactly
 *    the ratio of their volatilities *whatever `v` was*. One update therefore fixes the whole
 *    volatility vector up to a single shared scale; only the average of `v` over many updates
 *    supplies that (`E[v] = 0.5`). The scale is common to all companies, so a stale one nudges the
 *    entry bar rather than scrambling which company is the best buy, which is what the per-company
 *    moving average in `estimateVolatility` does at 40 samples.
 *
 * 2. **The direction is a coin with a published bias.** The price rises with probability
 *    `(50 + sign(b) * otlkMag) / 100`, so the edge is `sign(b) * otlkMag / 50 * mv / 100`: a known
 *    function of one hidden number. `otlkMag` moves by `+/- otlkMag * av` per update (with a floor
 *    near zero: `10 * otlkMag * av` under 5, a flat 1 under 1), `b` only flips when `otlkMag`
 *    crosses zero or at a market cycle, where it survives with probability 0.55. The filter below
 *    tracks the posterior over `(b, otlkMag)` from one direction bit per update, which is the
 *    market's own state variable rather than a mean of returns: a bit carries the same information
 *    whether `av` was large or small, and the multiplicative walk is known, so it does not have to
 *    assume a constant edge across a window the way `estimateEdge` and `blindCycle` do.
 *
 * Approximations, all of them second order:
 *  - The sign of the `otlkMag` step is modelled as a fair coin. In the game it is
 *    `(50 + clamp(otlkMagForecast - forecast, -45, 45)) / 100`, and `otlkMagForecast` is another
 *    hidden random walk that pulls `otlkMag` towards it; ignoring the pull widens the posterior
 *    instead of biasing it.
 *  - Prices are assumed to be the raw doubles the API returns (they are), so `av` is exact.
 */

/** Updates between market cycles (StockMarketConstants.TicksPerCycle). */
const CYCLE = 75
/** Chance a company keeps its direction through a cycle, same as blindCycle.ts. */
const SURVIVE = 0.55
const OUTLOOK_MAX = 50
const OUTLOOK_STEP = 0.5
const GRID = OUTLOOK_MAX / OUTLOOK_STEP + 1
/** `b === false` occupies the first GRID bins, `b === true` the second. */
const BINS = 2 * GRID
/** Keeps a contradictory direction bit from zeroing a bin the walk cannot reach again. */
const P_FLOOR = 1e-4

export interface DerivedState {
  symbols: string[]
  last: number[]
  /** Running mean of a company's move over that update's average move: exactly `mv / mean(mv)`. */
  relVol: number[]
  /** Running mean of the market's average move, i.e. `0.5 * mean(mv) / 100`. */
  meanMove: number
  /** Updates recorded, which is also this update's index within the market cycle. */
  updates: number
  /** Posterior over `(b, otlkMag)` per company. */
  mass: Float64Array[]
  /** Volatility as `getVolatility()` reports it, per company. */
  volatility: Map<string, number>
  /** Posterior standard deviation of the edge per company, in edge units. */
  edgeSd: Map<string, number>
  work: Float64Array
}

export function createDerivedState(): DerivedState {
  return {
    symbols: [],
    last: [],
    relVol: [],
    meanMove: 0,
    updates: 0,
    mass: [],
    volatility: new Map(),
    edgeSd: new Map(),
    work: new Float64Array(BINS),
  }
}

/** `otlkMagChange` from `updateStockPrices`. */
function outlookStep(outlook: number, av: number): number {
  if (outlook <= 1) return 1
  if (outlook < 5) return 10 * outlook * av
  return outlook * av
}

/** Add `weight` at `outlook` for `sign` (0 = b false, i.e. a falling bias), split across two bins. */
function addMass(buffer: Float64Array, sign: number, outlook: number, weight: number): void {
  const clamped = outlook < 0 ? 0 : outlook > OUTLOOK_MAX ? OUTLOOK_MAX : outlook
  const x = clamped / OUTLOOK_STEP
  const low = Math.min(GRID - 1, Math.floor(x))
  const frac = x - low
  const base = sign * GRID
  buffer[base + low] += weight * (1 - frac)
  if (low + 1 < GRID) buffer[base + low + 1] += weight * frac
}

/** One `otlkMag +/- step` for every bin, including the sign flip when it would cross zero. */
function walk(state: DerivedState, i: number, av: number): void {
  const mass = state.mass[i]
  const work = state.work
  work.fill(0)
  // Every bin hands out exactly its own weight, so the total is preserved except where a target is
  // clamped at OUTLOOK_MAX; the check below avoids a full normalising pass in the common case.
  let moved = 0
  for (let sign = 0; sign < 2; sign++) {
    const base = sign * GRID
    for (let j = 0; j < GRID; j++) {
      const weight = mass[base + j]
      if (!(weight > 0)) continue
      moved += weight
      const outlook = j * OUTLOOK_STEP
      const step = outlookStep(outlook, av)
      // Both signs of the step are equally likely (see the module comment).
      addMass(work, sign, outlook + step, weight / 2)
      const down = outlook - step
      if (down < 0) addMass(work, 1 - sign, -down, weight / 2)
      else addMass(work, sign, down, weight / 2)
    }
  }
  mass.set(work)
  if (Math.abs(moved - 1) > 1e-9) normalise(mass)
}

/** Weight one update's direction bit in. */
function weigh(mass: Float64Array, up: boolean): void {
  for (let sign = 0; sign < 2; sign++) {
    const s = sign === 0 ? -1 : 1
    const base = sign * GRID
    for (let j = 0; j < GRID; j++) {
      const p = (50 + s * j * OUTLOOK_STEP) / 100
      const clipped = p < P_FLOOR ? P_FLOOR : p > 1 - P_FLOOR ? 1 - P_FLOOR : p
      mass[base + j] *= up ? clipped : 1 - clipped
    }
  }
}

function normalise(mass: Float64Array): void {
  let total = 0
  for (let j = 0; j < BINS; j++) total += mass[j]
  if (!(total > 0) || !Number.isFinite(total)) {
    mass.fill(1 / BINS)
    return
  }
  for (let j = 0; j < BINS; j++) mass[j] /= total
}

/** A cycle may have flipped this company's direction: 55% keep it, 45% swap it. */
function cyclePrior(mass: Float64Array): void {
  for (let j = 0; j < GRID; j++) {
    const down = mass[j]
    const upward = mass[GRID + j]
    mass[j] = SURVIVE * down + (1 - SURVIVE) * upward
    mass[GRID + j] = SURVIVE * upward + (1 - SURVIVE) * down
  }
}

/** Posterior mean and standard deviation of `sign(b) * otlkMag`, the signed outlook. */
function signedOutlook(mass: Float64Array): { mean: number; sd: number } {
  let total = 0
  let first = 0
  let second = 0
  for (let sign = 0; sign < 2; sign++) {
    const s = sign === 0 ? -1 : 1
    const base = sign * GRID
    for (let j = 0; j < GRID; j++) {
      const p = mass[base + j]
      const value = s * j * OUTLOOK_STEP
      total += p
      first += p * value
      second += p * value * value
    }
  }
  if (!(total > 0)) return { mean: 0, sd: 0 }
  const mean = first / total
  // Bounded by OUTLOOK_MAX either way, so a negative rounding error cannot escape here.
  return { mean, sd: Math.sqrt(Math.max(0, second / total - mean * mean)) }
}

/**
 * Record this update and return the derived edge per company, or null until the first one has been
 * seen. `phase` is the update index within the cycle that carries the market boundary (from
 * `blindCycle`), or null while it is unknown — without it the filter simply misses the 55/45 prior
 * at boundaries and has to relearn a flip from the direction bits.
 */
export function observeDerived(
  state: DerivedState,
  prices: ReadonlyMap<string, number>,
  phase: number | null,
): Map<string, number> | null {
  if (state.symbols.length === 0) {
    state.symbols = [...prices.keys()]
    state.last = state.symbols.map((sym) => prices.get(sym) ?? 0)
    state.relVol = state.symbols.map(() => 1)
    state.mass = state.symbols.map(() => new Float64Array(BINS).fill(1 / BINS))
    return null
  }

  const moves = state.symbols.map((sym, i) => {
    const price = prices.get(sym) ?? state.last[i]
    const move = state.last[i] > 0 && price > 0 ? Math.expm1(Math.abs(Math.log(price / state.last[i]))) : 0
    return { price, move }
  })
  let total = 0
  for (const { move } of moves) total += move
  const average = total / moves.length
  const usable = average > 0

  // 1. The cycle boundary decides the company's direction before this update's price move.
  const boundary = phase !== null && state.updates % CYCLE === phase
  // 2. Observe the direction bit, then walk the outlook forward: updateStockPrices moves the price
  //    with the outlook it has, and only then changes it.
  const count = state.updates + 1
  for (let i = 0; i < state.symbols.length; i++) {
    const mass = state.mass[i]
    const { price, move } = moves[i]
    if (boundary) cyclePrior(mass)
    if (usable) {
      weigh(mass, price > state.last[i])
      normalise(mass)
      walk(state, i, move)
    }
    if (usable) {
      // Running means: the ratio is exact per update, the scale converges on E[v] = 0.5.
      state.relVol[i] += (move / average - state.relVol[i]) / count
    }
    state.last[i] = price
  }
  if (usable) state.meanMove += (average - state.meanMove) / count
  state.updates++

  const edges = new Map<string, number>()
  for (let i = 0; i < state.symbols.length; i++) {
    const volatility = 2 * state.relVol[i] * state.meanMove
    state.volatility.set(state.symbols[i], volatility)
    const { mean, sd } = signedOutlook(state.mass[i])
    if (volatility > 0) {
      edges.set(state.symbols[i], (mean / OUTLOOK_MAX) * volatility)
      state.edgeSd.set(state.symbols[i], (sd / OUTLOOK_MAX) * volatility)
    }
  }
  return edges
}
