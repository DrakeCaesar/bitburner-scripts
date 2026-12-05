import { NS } from "@ns"
import type { SimBand, SimJob } from "./simTypes.js"

/**
 * Owns the backdrop-simulation Web Worker.
 *
 * The worker source is the generated `simWorker.js` on home, read as text and started from a blob
 * URL — the same mechanism as `dnet/solvers/solverBridge.ts`. That keeps the market model off the
 * main thread and costs no game RAM: the file is never exec'd, only read.
 *
 * One job at a time. `start()` is a no-op while a job is running, so the trader can call it every
 * tick without piling up requests; `band` keeps the last good curve while the next one computes.
 */
export const SIM_WORKER_SCRIPT = "libraries/stock/simWorker.js"

interface WorkerReply {
  id: number
  progress?: { done: number; total: number }
  band?: SimBand
  error?: string
}

export class SimBridge {
  /** Last finished curve, or null until the first job lands. */
  band: SimBand | null = null
  /** Human-readable state for the Chart tab. */
  status = "not started"
  /** True while a job is running. */
  busy = false

  private worker: Worker | null = null
  private objectUrl: string | null = null
  private nextId = 1
  private runningId: number | null = null

  constructor(private readonly ns: NS) {}

  /** Ask for a new curve. Returns false when one is already running or the worker cannot start. */
  start(job: SimJob): boolean {
    if (this.busy) return false
    const worker = this.ensureWorker()
    if (!worker) return false
    const id = this.nextId++
    this.runningId = id
    this.busy = true
    this.status = `simulating 0/${job.seeds}`
    worker.postMessage({ id, job })
    return true
  }

  dispose(): void {
    if (this.worker) {
      this.worker.terminate()
      this.worker = null
    }
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl)
      this.objectUrl = null
    }
    this.busy = false
    this.runningId = null
  }

  private ensureWorker(): Worker | null {
    if (this.worker) return this.worker
    const source = this.ns.read(SIM_WORKER_SCRIPT)
    if (!source) {
      this.status = `missing ${SIM_WORKER_SCRIPT} (run the worker bundle)`
      return null
    }
    this.objectUrl = URL.createObjectURL(new Blob([source], { type: "text/javascript" }))
    const worker = new Worker(this.objectUrl)
    worker.onmessage = (event: MessageEvent<WorkerReply>) => this.onMessage(event.data)
    worker.onerror = (event) => {
      this.status = `worker failed: ${event.message || "unknown error"}`
      this.busy = false
      this.runningId = null
    }
    this.worker = worker
    return worker
  }

  private onMessage(reply: WorkerReply): void {
    // Ignore anything from a job that was superseded or cancelled.
    if (this.runningId !== null && reply.id !== this.runningId) return
    if (reply.progress) {
      this.status = `simulating ${reply.progress.done}/${reply.progress.total}`
      return
    }
    this.busy = false
    this.runningId = null
    if (reply.error) {
      this.status = `worker error: ${reply.error}`
      return
    }
    if (reply.band) {
      this.band = reply.band
      this.status = `${reply.band.seeds} seeds, ${reply.band.ticks} updates`
    }
  }
}
