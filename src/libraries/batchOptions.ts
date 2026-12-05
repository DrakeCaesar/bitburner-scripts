/** Batch algorithm constants (grow/weaken margins, RAM budgets, caps). */
export interface BatchOptions {
  /** GB kept free on home when sizing batch worker RAM. */
  homeReserveGb: number
  /** Multiply required grow threads (1 = exact, 1.1 = 10% extra). */
  growThreadsTopUp: number
  /** Multiply security delta when sizing weaken threads (1 = exact, 1.01 = 1% extra reduction). */
  weakenSecurityTopUp: number
  /** Fraction of worker RAM used when estimating parallel batch count. */
  ramThreshold: number
  /** Max parallel HWGW batches (use Infinity for no cap). */
  maxParallelBatches: number
  /** Max fraction of total prep RAM used when adding parallel prep targets. */
  prepParallelRamFraction: number
  /** Milliseconds between the operations of a batch. */
  batchDelay: number
  /**
   * Batch shape. "hwgw" is hack, weaken, grow, weaken: the first weaken cleans up after the hack
   * before the grow lands, and the cycle is four delays wide. "hgw" is hack, grow, and one weaken
   * that covers both — one operation fewer per batch and a three-delay cycle, at the cost of running
   * the grow while the hack's security is still up.
   */
  batchStrategy: BatchStrategy
  /**
   * How the thread counts meet the hosts that run them. "ram" computes one count for the whole farm
   * and places ops by free RAM; "perHost" rescales each grow/weaken op by the cores of the host it
   * lands on, which is what the game actually applies. Hack is never rescaled.
   */
  threadPlacement: ThreadPlacement
}

export type BatchStrategy = "hwgw" | "hgw"
export type ThreadPlacement = "ram" | "perHost"

export const DEFAULT_HOME_RESERVE_GB = 150
// The thread math is exact (the bench's three model fixes removed what these used to compensate for),
// and both effects are clamped by the game — surplus grow threads buy no money, surplus weaken
// threads buy no security, they only eat batch RAM. Padding them costs 8-13% of the income.
export const DEFAULT_GROW_THREADS_TOP_UP = 1
export const DEFAULT_WEAKEN_SECURITY_TOP_UP = 1
export const DEFAULT_RAM_THRESHOLD = 1
export const DEFAULT_MAX_PARALLEL_BATCHES = 25_000
export const DEFAULT_PREP_PARALLEL_RAM_FRACTION = 0.9
export const DEFAULT_BATCH_DELAY_MS = 5

export const DEFAULT_BATCH_OPTIONS: BatchOptions = {
  homeReserveGb: DEFAULT_HOME_RESERVE_GB,
  growThreadsTopUp: DEFAULT_GROW_THREADS_TOP_UP,
  weakenSecurityTopUp: DEFAULT_WEAKEN_SECURITY_TOP_UP,
  ramThreshold: DEFAULT_RAM_THRESHOLD,
  maxParallelBatches: DEFAULT_MAX_PARALLEL_BATCHES,
  prepParallelRamFraction: DEFAULT_PREP_PARALLEL_RAM_FRACTION,
  batchDelay: DEFAULT_BATCH_DELAY_MS,
  batchStrategy: "hgw",
  threadPlacement: "perHost",
}

export function resolveBatchOptions(partial?: Partial<BatchOptions>): BatchOptions {
  return { ...DEFAULT_BATCH_OPTIONS, ...partial }
}
