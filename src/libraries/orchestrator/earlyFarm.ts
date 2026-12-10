import { NS } from "@ns"
import { crawl } from "../crawl.js"

/**
 * Money engine for the start of a BitNode, before `batch.js` fits on home (or before Formulas.exe,
 * which the batcher needs). Every rooted host runs `grindLoop.js` loops against one target in a fixed
 * weaken/grow/hack split. It earns a fraction of what batching does, but it needs no formulas, no
 * prep phase and almost no RAM in the supervisor, and the weaken loops level hacking on the way.
 *
 * Deploys are all-or-nothing: whenever the target, the host set or a host's RAM changes, every loop
 * is killed and the farm is laid out again. Early in a node that happens a handful of times.
 */

export const FARM_SCRIPT = "hacking/grindLoop.js"

/** Share of farm threads per op. Grow takes the rest. */
const WEAKEN_SHARE = 0.2
const HACK_SHARE = 0.1
/** A new target must score this much better than the current one before the farm moves. */
const RETARGET_MARGIN = 1.5

export interface FarmStatus {
  target: string | null
  threads: number
  hosts: number
}

interface FarmHost {
  host: string
  threads: number
}

function scoreTarget(ns: NS, host: string): number {
  return ns.getServerMaxMoney(host) / Math.max(1, ns.getServerMinSecurityLevel(host))
}

function pickTarget(ns: NS, servers: readonly string[], current: string | null): string | null {
  const hackLevel = ns.getHackingLevel()
  // Half the player's level keeps hack/grow/weaken times short and the hack chance high.
  const levelCap = Math.max(1, Math.floor(hackLevel / 2))
  let best: string | null = null
  let bestScore = 0
  for (const host of servers) {
    if (host === "home" || !ns.hasRootAccess(host)) continue
    if (ns.getServerMaxMoney(host) <= 0) continue
    if (ns.getServerRequiredHackingLevel(host) > levelCap) continue
    const score = scoreTarget(ns, host)
    if (score > bestScore) {
      best = host
      bestScore = score
    }
  }
  if (best == null) {
    // Nothing under the cap yet (hack level 1): any rooted money server we can hack at all.
    for (const host of servers) {
      if (host === "home" || !ns.hasRootAccess(host) || ns.getServerMaxMoney(host) <= 0) continue
      if (ns.getServerRequiredHackingLevel(host) > hackLevel) continue
      const score = scoreTarget(ns, host)
      if (score > bestScore) {
        best = host
        bestScore = score
      }
    }
  }
  if (current != null && best != null && best !== current && ns.hasRootAccess(current)) {
    if (bestScore < scoreTarget(ns, current) * RETARGET_MARGIN) return current
  }
  return best
}

export class EarlyFarm {
  private target: string | null = null
  private layoutKey = ""
  private deployedThreads = 0
  private deployedHosts = 0

  status(): FarmStatus {
    return { target: this.target, threads: this.deployedThreads, hosts: this.deployedHosts }
  }

  /**
   * Keep the farm deployed. `homeReserveGb` is left free on home (beyond what is already used) for
   * the supervisor's task scripts.
   */
  tick(ns: NS, homeReserveGb: number): FarmStatus {
    const servers = crawl(ns)
    if (!servers.includes("home")) servers.push("home")

    const target = pickTarget(ns, servers, this.target)
    if (target == null) {
      this.stop(ns)
      return this.status()
    }

    const hosts = servers.filter((host) => ns.hasRootAccess(host) && ns.getServerMaxRam(host) > 0)
    const key = `${target}|${hosts.map((host) => `${host}:${ns.getServerMaxRam(host)}`).join(",")}`
    if (key === this.layoutKey) return this.status()

    this.stop(ns)
    this.target = target
    this.layoutKey = key
    this.deploy(ns, target, hosts, homeReserveGb)
    return this.status()
  }

  /** Kill every farm loop on every host. */
  stop(ns: NS): void {
    for (const host of crawl(ns).concat("home")) {
      if (ns.hasRootAccess(host)) ns.scriptKill(FARM_SCRIPT, host)
    }
    this.target = null
    this.layoutKey = ""
    this.deployedThreads = 0
    this.deployedHosts = 0
  }

  private deploy(ns: NS, target: string, hosts: readonly string[], homeReserveGb: number): void {
    const threadRam = ns.getScriptRam(FARM_SCRIPT, "home")
    if (threadRam <= 0) return

    const pool: FarmHost[] = []
    for (const host of hosts) {
      let free = ns.getServerMaxRam(host) - ns.getServerUsedRam(host)
      if (host === "home") free -= homeReserveGb
      const threads = Math.floor(free / threadRam)
      if (threads > 0) pool.push({ host, threads })
    }
    pool.sort((a, b) => b.threads - a.threads)

    const total = pool.reduce((sum, entry) => sum + entry.threads, 0)
    if (total === 0) return
    // Locals are not named after the ops: the RAM walker would charge ns.weaken/grow/hack for them.
    const weakenThreads = Math.max(1, Math.ceil(total * WEAKEN_SHARE))
    const hackThreads = Math.floor(total * HACK_SHARE)
    const growThreads = Math.max(0, total - weakenThreads - hackThreads)
    const wanted: Array<[string, number]> = [
      ["weaken", weakenThreads],
      ["grow", growThreads],
      ["hack", hackThreads],
    ]

    const used = new Set<string>()
    let placed = 0
    for (const [op, count] of wanted) {
      let left = count
      for (const entry of pool) {
        if (left <= 0) break
        if (entry.threads <= 0) continue
        const threads = Math.min(left, entry.threads)
        if (entry.host !== "home") ns.scp(FARM_SCRIPT, entry.host, "home")
        const pid = ns.exec(FARM_SCRIPT, entry.host, { threads, temporary: true }, target, op, 0)
        if (pid === 0) continue
        entry.threads -= threads
        left -= threads
        placed += threads
        used.add(entry.host)
      }
    }
    this.deployedThreads = placed
    this.deployedHosts = used.size
  }
}
