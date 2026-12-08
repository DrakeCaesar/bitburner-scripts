import { NS } from "@ns"
import type { WorkerDnetApi } from "./dnetApi.js"
import type { FormulasServerDetails } from "./taskTiming.js"
import {
  estimateAuthMs,
  estimateHeartbleedMs,
  estimateLabradarMs,
  estimateLabreportMs,
  estimateMigrateMs,
  estimateReallocMs,
} from "./taskTiming.js"
import {
  NOT_NEIGHBOR_MESSAGE,
  noAuthFeedbackMessage,
  type NeighborProbeStatus,
  type WorkerCommand,
  parseAuthFeedback,
} from "./protocol.js"
import { parseLabradarGoal } from "../solvers/labyrinth/parseGoal.js"
import { WORKER_SCRIPT } from "./constants.js"
import { copyWorkerFiles } from "./deploy.js"
import { measureHostRam, priorityMet, runReallocOnce, runReallocUntil } from "./realloc.js"

function normalizeFeedback(data: unknown): string | undefined {
  if (typeof data === "string") return data
  if (typeof data === "boolean") return data ? "true" : "false"
  if (typeof data === "number" && Number.isFinite(data)) return String(data)
  return undefined
}

function parseAuthLog(log: string, guess: string): { data: string; message: string } | null {
  try {
    const entry: unknown = JSON.parse(log)
    if (typeof entry !== "object" || entry === null) return null
    const rec = entry as Record<string, unknown>
    if (String(rec.passwordAttempted) !== guess) return null
    const code = rec.code
    if (code !== 401 && code !== "401") return null
    if (typeof rec.message !== "string") return null
    const data = parseAuthFeedback(rec.data)
    if (data === undefined) return null
    return { data, message: rec.message }
  } catch {
    return null
  }
}

function isLabyrinthMoveGuess(guess: string): boolean {
  return guess === "n" || guess === "e" || guess === "s" || guess === "w"
}

/** Heartbeat reads per auth attempt and how many rounds before the worker gives up on the log. */
const AUTH_FEEDBACK_LOGS = 10
const AUTH_FEEDBACK_ROUNDS = 3

function labyrinthMoveMessage(message: string | undefined): boolean {
  if (!message) return false
  return (
    message.includes("You have moved to") || message.includes("still at") || message.includes("You cannot go that way")
  )
}

function isNeighbor(dnet: WorkerDnetApi, target: string): boolean {
  try {
    return dnet.getServerDetails(target).isConnectedToCurrentServer
  } catch {
    return false
  }
}

function readFormulasDetails(dnet: WorkerDnetApi, target: string): FormulasServerDetails | null {
  try {
    return dnet.getServerDetails(target) as FormulasServerDetails
  } catch {
    return null
  }
}

type AuthCommand = Extract<WorkerCommand, { type: "auth" }>

export async function runAuthCommand(ns: NS, dnet: WorkerDnetApi, cmd: AuthCommand, replyPort: number): Promise<void> {
  const workerHost = ns.getHostname()

  const writeDeadline = (deadlineAt: number): void => {
    ns.port.write(
      replyPort,
      JSON.stringify({
        type: "deadline",
        commandId: cmd.commandId,
        workerHost,
        commandType: "auth",
        deadlineAt,
      })
    )
  }

  const writeResult = (result: { success: boolean; feedback?: string; message?: string; code?: number }): void => {
    ns.port.write(
      replyPort,
      JSON.stringify({
        type: "authResult",
        commandId: cmd.commandId,
        target: cmd.target,
        solverId: cmd.solverId,
        workerHost,
        guess: cmd.guess,
        ...result,
      })
    )
  }

  if (!isNeighbor(dnet, cmd.target)) {
    writeResult({ success: false, message: NOT_NEIGHBOR_MESSAGE })
    return
  }

  if (dnet.getServerDetails(cmd.target).hasSession && !isLabyrinthMoveGuess(cmd.guess)) {
    writeResult({ success: true, feedback: cmd.guess })
    return
  }

  const details = readFormulasDetails(dnet, cmd.target)
  if (!details) {
    writeResult({ success: false, message: "noDetails" })
    return
  }

  writeDeadline(Date.now() + estimateAuthMs(ns, details, cmd.guess))

  try {
    const result = await dnet.authenticate(cmd.target, cmd.guess)
    if (result.success || result.code === 200) {
      writeResult({
        success: true,
        feedback: normalizeFeedback(result.data),
        code: result.code,
      })
      return
    }

    if (result.code !== 401) {
      writeResult({
        success: false,
        message: result.message,
        code: result.code,
      })
      return
    }

    if (isLabyrinthMoveGuess(cmd.guess) && labyrinthMoveMessage(result.message)) {
      writeResult({
        success: false,
        feedback: normalizeFeedback(result.data),
        message: result.message,
        code: result.code,
      })
      return
    }

    // Model feedback ("Higher"/"Lower", charsets, ...) exists only in the server's log. Noise traffic
    // can outpace one-at-a-time peeks on busy servers, which would pin this worker (and every target
    // sharing it) in an endless heartbeat loop, so read a batch and bound the attempts.
    let lastHeartbleed: { success: boolean; logs: string[]; message?: string } | null = null
    for (let round = 0; round < AUTH_FEEDBACK_ROUNDS; round++) {
      writeDeadline(Date.now() + estimateHeartbleedMs(ns, details))

      const hb = await dnet.heartbleed(cmd.target, { peek: true, logsToCapture: AUTH_FEEDBACK_LOGS })
      lastHeartbleed = hb
      if (!hb.success || hb.logs.length === 0) break

      const matched = hb.logs.map((log) => parseAuthLog(log, cmd.guess)).find((row) => row != null)
      if (matched) {
        writeResult({
          success: false,
          feedback: matched.data,
          message: matched.message,
          code: result.code,
        })
        return
      }

      if (hb.logs.length < AUTH_FEEDBACK_LOGS) break
      // Discard the inspected noise so the next peek moves toward the auth entry.
      await dnet.heartbleed(cmd.target, { logsToCapture: AUTH_FEEDBACK_LOGS })
    }

    writeResult({
      success: false,
      // No `code`: the altitude/hint was lost, so this is not the 401 "judged wrong" every solver
      // reads as "that guess is spent". The guess was evaluated in the game, but from the solver's
      // point of view nothing came back, and re-asking it is the only way to recover the reading.
      message: lastHeartbleed ? noAuthFeedbackMessage(lastHeartbleed) : "no auth feedback (heartbleed failed)",
    })
  } catch {
    writeResult({ success: false, message: "auth command error" })
  }
}

export async function runLabreportCommand(
  ns: NS,
  dnet: WorkerDnetApi,
  cmd: Extract<WorkerCommand, { type: "labreport" }>,
  replyPort: number
): Promise<void> {
  const workerHost = ns.getHostname()

  const writeFailure = (message: string): void => {
    ns.port.write(
      replyPort,
      JSON.stringify({
        type: "labreportResult",
        commandId: cmd.commandId,
        target: cmd.target,
        solverId: cmd.solverId,
        workerHost,
        success: false,
        message,
      })
    )
  }

  const writeSuccess = (payload: {
    coords: [number, number]
    north: boolean
    east: boolean
    south: boolean
    west: boolean
  }): void => {
    ns.port.write(
      replyPort,
      JSON.stringify({
        type: "labreportResult",
        commandId: cmd.commandId,
        target: cmd.target,
        solverId: cmd.solverId,
        workerHost,
        success: true,
        ...payload,
      })
    )
  }

  if (!dnet.labreport) {
    writeFailure("labreport API unavailable")
    return
  }

  if (!isNeighbor(dnet, cmd.target)) {
    writeFailure(NOT_NEIGHBOR_MESSAGE)
    return
  }

  const details = readFormulasDetails(dnet, cmd.target)
  if (details) {
    ns.port.write(
      replyPort,
      JSON.stringify({
        type: "deadline",
        commandId: cmd.commandId,
        workerHost,
        commandType: "labreport",
        deadlineAt: Date.now() + estimateLabreportMs(ns, details),
      })
    )
  }

  try {
    const result = await dnet.labreport()
    if (!result.success) {
      writeFailure(result.message ?? "labreport failed")
      return
    }
    if (!Array.isArray(result.coords) || result.coords.length < 2) {
      writeFailure("labreport returned invalid coords")
      return
    }
    const x = Number(result.coords[0])
    const y = Number(result.coords[1])
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      writeFailure("labreport returned invalid coords")
      return
    }
    writeSuccess({
      coords: [x, y],
      north: result.north === true,
      east: result.east === true,
      south: result.south === true,
      west: result.west === true,
    })
  } catch {
    writeFailure("labreport error")
  }
}

export async function runLabradarCommand(
  ns: NS,
  dnet: WorkerDnetApi,
  cmd: Extract<WorkerCommand, { type: "labradar" }>,
  replyPort: number
): Promise<void> {
  const workerHost = ns.getHostname()
  const [originX, originY] = cmd.origin

  const writeResult = (payload: { success: boolean; message?: string; goal?: [number, number] | null }): void => {
    ns.port.write(
      replyPort,
      JSON.stringify({
        type: "labradarResult",
        commandId: cmd.commandId,
        target: cmd.target,
        solverId: cmd.solverId,
        workerHost,
        origin: [originX, originY] as [number, number],
        ...payload,
      })
    )
  }

  if (!dnet.labradar) {
    writeResult({ success: false, message: "labradar API unavailable" })
    return
  }

  if (!isNeighbor(dnet, cmd.target)) {
    writeResult({ success: false, message: NOT_NEIGHBOR_MESSAGE })
    return
  }

  const details = readFormulasDetails(dnet, cmd.target)
  if (details) {
    ns.port.write(
      replyPort,
      JSON.stringify({
        type: "deadline",
        commandId: cmd.commandId,
        workerHost,
        commandType: "labradar",
        deadlineAt: Date.now() + estimateLabradarMs(ns, details),
      })
    )
  }

  try {
    const result = await dnet.labradar()
    if (!result.success || typeof result.message !== "string") {
      writeResult({ success: false, message: result.message ?? "labradar failed", goal: null })
      return
    }
    const goal = parseLabradarGoal(result.message, originX, originY)
    writeResult({ success: true, message: result.message, goal })
  } catch {
    writeResult({ success: false, message: "labradar error", goal: null })
  }
}

export async function runHeartbleedCommand(
  ns: NS,
  dnet: WorkerDnetApi,
  cmd: Extract<WorkerCommand, { type: "heartbleed" }>,
  replyPort: number
): Promise<void> {
  const workerHost = ns.getHostname()

  const writeResult = (logEntries: string[]): void => {
    ns.port.write(
      replyPort,
      JSON.stringify({
        type: "heartbleedResult",
        commandId: cmd.commandId,
        target: cmd.target,
        solverId: cmd.solverId,
        logEntries,
      })
    )
  }

  if (!isNeighbor(dnet, cmd.target)) {
    writeResult([])
    return
  }

  const details = readFormulasDetails(dnet, cmd.target)
  if (details) {
    ns.port.write(
      replyPort,
      JSON.stringify({
        type: "deadline",
        commandId: cmd.commandId,
        workerHost,
        commandType: "heartbleed",
        deadlineAt: Date.now() + estimateHeartbleedMs(ns, details),
      })
    )
  }

  try {
    const result = await dnet.heartbleed(cmd.target)
    writeResult(result.success ? result.logs : [])
  } catch {
    writeResult([])
  }
}

export async function runReallocCommand(
  ns: NS,
  dnet: WorkerDnetApi,
  cmd: Extract<WorkerCommand, { type: "realloc" }>,
  replyPort: number
): Promise<void> {
  const workerHost = ns.getHostname()
  const host = cmd.host

  const writeDeadline = (): void => {
    ns.port.write(
      replyPort,
      JSON.stringify({
        type: "deadline",
        commandId: cmd.commandId,
        workerHost,
        commandType: "realloc",
        deadlineAt: Date.now() + estimateReallocMs(ns),
      })
    )
  }

  const writeResult = (freeRam: number, blockedRam: number): void => {
    ns.port.write(
      replyPort,
      JSON.stringify({
        type: "reallocResult",
        commandId: cmd.commandId,
        workerHost,
        host,
        priority: cmd.priority,
        freeRam,
        blockedRam,
      })
    )
  }

  if (!dnet.memoryReallocation) {
    const ram = measureHostRam(ns, dnet, host)
    writeResult(ram.freeRam, ram.blockedRam)
    return
  }

  if (cmd.priority === 3) {
    if (priorityMet(ns, dnet, host, cmd.priority)) {
      const ram = measureHostRam(ns, dnet, host)
      writeResult(ram.freeRam, ram.blockedRam)
      return
    }
    writeDeadline()
    const ram = await runReallocOnce(ns, dnet, host)
    writeResult(ram.freeRam, ram.blockedRam)
    return
  }

  const ram = await runReallocUntil(ns, dnet, host, cmd.priority, writeDeadline)
  writeResult(ram.freeRam, ram.blockedRam)
}

export async function runMigrateCommand(
  ns: NS,
  dnet: WorkerDnetApi,
  cmd: Extract<WorkerCommand, { type: "migrate" }>,
  replyPort: number
): Promise<void> {
  const workerHost = ns.getHostname()
  const target = cmd.target

  const writeDeadline = (): void => {
    ns.port.write(
      replyPort,
      JSON.stringify({
        type: "deadline",
        commandId: cmd.commandId,
        workerHost,
        commandType: "migrate",
        deadlineAt: Date.now() + estimateMigrateMs(ns),
      })
    )
  }

  const writeResult = (success: boolean, message?: string): void => {
    ns.port.write(
      replyPort,
      JSON.stringify({
        type: "migrateResult",
        commandId: cmd.commandId,
        workerHost,
        target,
        success,
        ...(message ? { message } : {}),
      })
    )
  }

  if (!dnet.induceServerMigration) {
    writeResult(false, "induceServerMigration unavailable")
    return
  }

  if (!isNeighbor(dnet, target)) {
    writeResult(false, NOT_NEIGHBOR_MESSAGE)
    return
  }

  writeDeadline()
  try {
    const result = await dnet.induceServerMigration(target)
    writeResult(result.success, result.message)
  } catch {
    writeResult(false, "induceServerMigration failed")
  }
}

export async function runSpawnCommand(
  ns: NS,
  dnet: WorkerDnetApi,
  cmd: Extract<WorkerCommand, { type: "spawn" }>,
  replyPort: number,
  activeSessionId: number
): Promise<void> {
  const workerHost = ns.getHostname()
  let childPid = 0
  let success = false
  let message = ""

  try {
    const remote = cmd.remote === true

    if (!remote) {
      let neighbors: string[] = []
      try {
        neighbors = dnet.probe()
      } catch {
        neighbors = []
      }
      if (!neighbors.includes(cmd.target)) {
        message = NOT_NEIGHBOR_MESSAGE
      }
    }

    if (!message) {
      try {
        if (!dnet.getServerDetails(cmd.target).hasSession) {
          if (cmd.password === undefined) {
            message = "auth failed"
          } else {
            await ensureTargetAuth(dnet, cmd.target, cmd.password)
            if (!dnet.getServerDetails(cmd.target).hasSession) {
              message = "auth failed"
            }
          }
        }
      } catch {
        message = "auth failed"
      }
    }

    if (!message) {
      const scpError = await copyWorkerFiles(ns, cmd.target, workerHost)
      if (scpError != null) {
        message = scpError
      }
    }

    if (!message) {
      const childRam = ns.getScriptRam(WORKER_SCRIPT, cmd.target)
      const free = ns.getServerMaxRam(cmd.target) - ns.getServerUsedRam(cmd.target)
      if (childRam > free) {
        message = `need ${childRam.toFixed(1)}GB, ${free.toFixed(1)}GB free`
      } else {
        childPid = ns.exec(WORKER_SCRIPT, cmd.target, 1, activeSessionId, cmd.port, cmd.password ?? "")
        if (childPid > 0) {
          success = true
        } else {
          message = "exec failed"
        }
      }
    }
  } catch (err) {
    message = err instanceof Error ? err.message : "spawn error"
  }

  ns.port.write(
    replyPort,
    JSON.stringify({
      type: "spawnResult",
      commandId: cmd.commandId,
      workerHost,
      target: cmd.target,
      success,
      childPid,
      ...(message ? { message } : {}),
    })
  )
}

function dnetHostDepth(dnet: WorkerDnetApi, host: string): number | null {
  try {
    if (dnet.getDepth) {
      const depth = dnet.getDepth(host)
      return depth >= 0 ? depth : null
    }
    const details = dnet.getServerDetails(host)
    return details.isOnline ? details.depth : null
  } catch {
    return null
  }
}

function probeNeighbor(ns: NS, dnet: WorkerDnetApi, host: string): NeighborProbeStatus {
  let detailsKnown = false
  let isOnline = false
  let isConnected = false
  let hasSession = false
  let depth: number | null = null
  try {
    const details = dnet.getServerDetails(host)
    detailsKnown = true
    isOnline = details.isOnline
    isConnected = details.isConnectedToCurrentServer
    hasSession = details.hasSession
    depth = isOnline ? details.depth : null
  } catch {
    return {
      host,
      detailsKnown: false,
      isOnline: false,
      isConnected: false,
      hasSession: false,
      workerRunning: false,
      workerKnown: false,
      depth: null,
    }
  }

  let workerRunning = false
  let workerKnown = false
  if (isOnline && isConnected && hasSession) {
    try {
      workerRunning = ns.isRunning(WORKER_SCRIPT, host)
      workerKnown = true
    } catch {
      workerKnown = false
    }
  }

  if (depth === null) depth = dnetHostDepth(dnet, host)

  return {
    host,
    detailsKnown,
    isOnline,
    isConnected,
    hasSession,
    workerRunning,
    workerKnown,
    depth,
  }
}

export async function runRestoreSessionCommand(
  ns: NS,
  dnet: WorkerDnetApi,
  cmd: Extract<WorkerCommand, { type: "restoreSession" }>,
  replyPort: number
): Promise<void> {
  const workerHost = ns.getHostname()

  const writeResult = (success: boolean, message?: string): void => {
    ns.port.write(
      replyPort,
      JSON.stringify({
        type: "restoreSessionResult",
        commandId: cmd.commandId,
        workerHost,
        target: cmd.target,
        success,
        ...(message ? { message } : {}),
      })
    )
  }

  if (cmd.target !== workerHost && !isNeighbor(dnet, cmd.target)) {
    writeResult(false, NOT_NEIGHBOR_MESSAGE)
    return
  }

  try {
    if (dnet.getServerDetails(cmd.target).hasSession) {
      writeResult(true)
      return
    }
    if (cmd.password === undefined) {
      writeResult(false, "auth failed")
      return
    }
    await ensureTargetAuth(dnet, cmd.target, cmd.password)
    if (dnet.getServerDetails(cmd.target).hasSession) {
      writeResult(true)
      return
    }
    writeResult(false, "auth failed")
  } catch {
    writeResult(false, "auth failed")
  }
}

export async function ensureTargetAuth(
  dnet: WorkerDnetApi,
  target: string,
  password: string | undefined
): Promise<void> {
  if (password === undefined) return
  try {
    if (dnet.getServerDetails(target).hasSession) return
    if (dnet.connectToSession?.(target, password).success) return
    await dnet.authenticate(target, password)
  } catch {
    /* ignore */
  }
}

export async function runProbe(ns: NS, dnet: WorkerDnetApi, replyPort: number, commandId: number): Promise<void> {
  const workerHost = ns.getHostname()
  let neighbors: string[] = []
  try {
    neighbors = dnet.probe()
  } catch {
    neighbors = []
  }
  const neighborStatus = neighbors.map((host) => probeNeighbor(ns, dnet, host))
  const workerRam = ns.getScriptRam(WORKER_SCRIPT, workerHost)
  const totalFree = ns.getServerMaxRam(workerHost) - ns.getServerUsedRam(workerHost)
  const blockedRam = dnet.getBlockedRam?.(workerHost) ?? 0
  const workerDepth = dnetHostDepth(dnet, workerHost)
  let selfHasSession = false
  try {
    selfHasSession = dnet.getServerDetails(workerHost).hasSession
  } catch {
    selfHasSession = false
  }
  ns.port.write(
    replyPort,
    JSON.stringify({
      type: "probeResult",
      commandId,
      workerHost,
      neighbors,
      neighborStatus,
      workerDepth,
      selfHasSession,
      freeRam: totalFree - workerRam,
      blockedRam,
    })
  )
}

export async function ensureSelfAuth(
  dnet: WorkerDnetApi,
  hostname: string,
  password: string | undefined
): Promise<void> {
  if (password === undefined) return
  try {
    const details = dnet.getServerDetails(hostname)
    if (details.hasSession) return
    await dnet.authenticate(hostname, password)
  } catch {
    /* ignore */
  }
}
