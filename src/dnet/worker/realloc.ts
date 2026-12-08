import { NS } from "@ns"
import { STASIS_RAM_GB, WORKER_SCRIPT } from "./constants.js"
import type { WorkerDnetApi } from "./dnetApi.js"

/** 1 = worker RAM, 2 = additional stasis RAM, 3 = one opportunistic clear step. */
export type ReallocPriority = 1 | 2 | 3

export interface HostRamSnapshot {
  freeRam: number
  blockedRam: number
}

function scriptRam(ns: NS, script: string, host: string): number {
  if (ns.fileExists(script, host)) return ns.getScriptRam(script, host)
  if (ns.fileExists(script, "home")) return ns.getScriptRam(script, "home")
  return 0
}

function ramTargetGb(ns: NS, host: string, priority: ReallocPriority): number {
  if (priority === 1) return scriptRam(ns, WORKER_SCRIPT, host)
  if (priority === 2) return STASIS_RAM_GB
  return 0
}

export function measureHostRam(ns: NS, dnet: WorkerDnetApi, host: string): HostRamSnapshot {
  return {
    freeRam: ns.getServerMaxRam(host) - ns.getServerUsedRam(host),
    blockedRam: dnet.getBlockedRam?.(host) ?? 0,
  }
}

export function priorityMet(ns: NS, dnet: WorkerDnetApi, host: string, priority: ReallocPriority): boolean {
  const { freeRam, blockedRam } = measureHostRam(ns, dnet, host)
  if (priority === 3) return blockedRam <= 0
  if (blockedRam <= 0) return true
  return freeRam >= ramTargetGb(ns, host, priority)
}

/** Run at most one memoryReallocation call (P3 idle cleanup). */
export async function runReallocOnce(ns: NS, dnet: WorkerDnetApi, host: string): Promise<HostRamSnapshot> {
  if (!dnet.memoryReallocation) return measureHostRam(ns, dnet, host)
  const { blockedRam } = measureHostRam(ns, dnet, host)
  if (blockedRam <= 0) return measureHostRam(ns, dnet, host)
  try {
    await dnet.memoryReallocation(host)
  } catch {
    /* ignore */
  }
  return measureHostRam(ns, dnet, host)
}

/** Run memoryReallocation until the priority target is met or blocked RAM is cleared. */
export async function runReallocUntil(
  ns: NS,
  dnet: WorkerDnetApi,
  host: string,
  priority: ReallocPriority,
  beforeStep?: () => void
): Promise<HostRamSnapshot> {
  if (!dnet.memoryReallocation) return measureHostRam(ns, dnet, host)

  while (true) {
    if (priorityMet(ns, dnet, host, priority)) break
    const { blockedRam } = measureHostRam(ns, dnet, host)
    if (blockedRam <= 0) break
    try {
      beforeStep?.()
      const result = await dnet.memoryReallocation(host)
      if (!result.success || measureHostRam(ns, dnet, host).blockedRam >= blockedRam) break
    } catch {
      break
    }
  }

  return measureHostRam(ns, dnet, host)
}
