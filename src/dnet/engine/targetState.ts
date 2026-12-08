import { getServerDetails, tryConnect } from "../api/server.js"
import type { SessionArchive } from "../history/sessionArchive.js"
import type { AuthTarget, DnetApi, ServerDetails } from "../types.js"

export function targetModelChanged(target: AuthTarget, details: ServerDetails | null): boolean {
  return !!details?.isOnline && (target.modelId !== details.modelId || target.format !== details.passwordFormat)
}

/** Clear in-flight auth dispatch fields (solver session is kept). */
export function clearAuthDispatch(target: AuthTarget): void {
  target.pendingGuess = null
  target.pendingDetail = null
  target.workerHost = null
  target.awaitProbeAfter = false
  target.awaitProbeWorker = null
}

export function knownPassword(target: AuthTarget, passwords: Map<string, string>): string | null {
  return target.password ?? passwords.get(target.host) ?? null
}

/** Game truth: host has an active session or we know the password. */
export function isTargetAuthed(target: AuthTarget, dnet: DnetApi, passwords: Map<string, string>): boolean {
  if (knownPassword(target, passwords) != null) return true
  const details = getServerDetails(dnet, target.host)
  return details?.isOnline === true && details.hasSession
}

export interface MarkAuthedOptions {
  password?: string | null
  passwords?: Map<string, string>
  sessionArchive?: SessionArchive
}

/**
 * Single write path for a cracked host. Sets solved, stores password when known,
 * and clears any in-flight auth work.
 */
export function markTargetAuthed(target: AuthTarget, dnet: DnetApi, options: MarkAuthedOptions = {}): boolean {
  if (target.status === "unsupported" || target.status === "offline") return false

  const password =
    options.password ?? (options.passwords ? knownPassword(target, options.passwords) : null) ?? target.password
  if (password != null) {
    tryConnect(dnet, target.host, password)
    target.password = password
    options.passwords?.set(target.host, password)
  }

  const details = getServerDetails(dnet, target.host)
  if (password == null && details?.hasSession !== true) return false

  target.status = "solved"
  target.lastError = null
  clearAuthDispatch(target)
  options.sessionArchive?.discardHost(target.host)
  return true
}

/** Host was solved but lost its session; restart auth from scratch. */
export function markTargetSessionLost(target: AuthTarget): void {
  target.status = "queued"
  target.solverState = null
  target.solverId = null
  target.retryAt = null
  target.lastError = null
  clearAuthDispatch(target)
}

/**
 * Set waiting_worker for resource blocks. Never downgrades an authed host.
 * Returns true when the target is authed and auth work should stop.
 */
export function markBlockedOnWorker(
  target: AuthTarget,
  dnet: DnetApi,
  passwords: Map<string, string>,
  error: string,
  sessionArchive?: SessionArchive
): boolean {
  if (isTargetAuthed(target, dnet, passwords)) {
    markTargetAuthed(target, dnet, { passwords, sessionArchive })
    return true
  }
  target.status = "waiting_worker"
  target.lastError = error
  return false
}

/**
 * Align coordinator status with game auth truth (hasSession / known password).
 * Also detects session loss on solved targets without a stored password, and revives offline
 * targets: the game deletes darknet servers when they go offline and reuses their hostnames, so
 * "offline" is only a snapshot and a host can reappear as a different server.
 */
export function syncTargetAuthState(
  target: AuthTarget,
  dnet: DnetApi,
  passwords: Map<string, string>,
  sessionArchive?: SessionArchive,
  clearSavedPassword?: (host: string) => void
): void {
  const details = getServerDetails(dnet, target.host)

  if (targetModelChanged(target, details) && details) {
    // Churn can reuse a hostname without the coordinator ever observing it offline.
    passwords.delete(target.host)
    clearSavedPassword?.(target.host)
    sessionArchive?.discardHost(target.host)
    target.modelId = details.modelId
    target.format = details.passwordFormat
    target.password = null
    target.guessCount = 0
    target.unjudgedStreak = 0
    markTargetSessionLost(target)
    return
  }
  if (target.status === "unsupported") return
  if (target.status === "offline") {
    if (!details?.isOnline) return
    if (target.password != null && !tryConnect(dnet, target.host, target.password)) {
      target.password = null
      passwords.delete(target.host)
    }
    target.modelId = details.modelId
    target.format = details.passwordFormat
    target.solverId = null
    target.solverState = null
    target.retryAt = null
    target.lastError = null
    clearAuthDispatch(target)
    target.status = "queued"
    return
  }

  if (knownPassword(target, passwords) != null || (details?.isOnline === true && details.hasSession)) {
    markTargetAuthed(target, dnet, { passwords, sessionArchive })
    return
  }

  if (target.status !== "solved") return

  if (details?.isOnline && details.isConnectedToCurrentServer && !details.hasSession) {
    markTargetSessionLost(target)
  }
}

export function syncAllTargetAuthState(
  targets: Map<string, AuthTarget>,
  dnet: DnetApi,
  passwords: Map<string, string>,
  sessionArchive: SessionArchive,
  clearSavedPassword: (host: string) => void
): void {
  for (const target of targets.values()) {
    syncTargetAuthState(target, dnet, passwords, sessionArchive, clearSavedPassword)
  }
}

/** Host is ready for worker spawn / stasis (authed per game truth). */
export function isTargetReadyForWorker(target: AuthTarget, dnet: DnetApi, passwords: Map<string, string>): boolean {
  return isTargetAuthed(target, dnet, passwords)
}
