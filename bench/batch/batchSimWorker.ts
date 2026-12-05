/**
 * One batch-simulator job, off the page's thread.
 *
 * Imports the same core the page and the CLI do, so there is one copy of the model: Vite serves it
 * from source in dev (editing bench/batch reloads the page and the worker) and bundles it for a
 * build. Message contract is the one ToolUi.poolFrom schedules against: {index, job} in,
 * {index, result} or {index, error} out.
 */
import { runScenario, type BenchFlags, type ScenarioSpec, type WorldConfig } from "./batchSimCore"

/** The worker scope, without pulling lib.webworker into a page-shaped tsconfig. */
const scope = self as unknown as {
  postMessage(message: unknown): void
  onmessage: ((event: MessageEvent) => void) | null
}

export interface BatchSimJob {
  spec: ScenarioSpec
  world: WorldConfig
  flags: BenchFlags
}

scope.onmessage = (event: MessageEvent) => {
  const data = (event.data ?? {}) as { index: number; job: BatchSimJob }
  const { spec, world, flags } = data.job
  runScenario(spec, world, flags)
    .then((result) => scope.postMessage({ index: data.index, result }))
    .catch((error: unknown) =>
      scope.postMessage({ index: data.index, error: String((error as Error)?.stack ?? error) })
    )
}
