import { runCoordinator } from "../../src/dnet/engine/coordinator.ts"
import { main as worker } from "../../src/dnet/worker/main.ts"
import { main as stasis } from "../../src/dnet/stasis/stasisLink.ts"
import { main as watcher } from "../../src/dnet/mutationWatcher.ts"
import { SolverBridge } from "../../src/dnet/solvers/solverBridge.ts"
import { SOLVER_MODULES } from "../../src/dnet/solvers/registry.ts"
import { WORKER_SCP_FILES } from "../../src/dnet/worker/constants.ts"
import { STASIS_SCRIPT, WORKER_SCRIPT, MUTATION_WATCHER_SCRIPT, PORT_POOL_START } from "../../src/dnet/constants.ts"
import * as game from "virtual:dnet-game"
import { mulberry32 } from "./labyrinthBenchCore.ts"
import { trackDeadlines } from "./crawlDeadlines.mjs"

const topologies = ["normal", "cruel", "merciless", "uber", "eternal", "endless", "final", "bonus"]
export function scenarioFor(topology) {
  if (!topologies.includes(topology)) throw Error(`Unknown DNet topology: ${topology}`)
  return `${topology}-v2`
}
export const scenario = scenarioFor("normal")

// No wall-clock worker messaging in a virtual-time run. Solver inputs still have
// structured-clone semantics, just as on the other side of the game worker port.
class LocalSolvers extends SolverBridge {
  async init(key, details) {
    return SOLVER_MODULES[key].init(details)
  }
  async nextGuess(key, old, ctx) {
    const state = structuredClone(old)
    return { state, guess: SOLVER_MODULES[key].nextGuess(state, ctx) }
  }
  async applyResult(key, state, guess, result, ctx) {
    return SOLVER_MODULES[key].applyResult(structuredClone(state), guess, result, ctx)
  }
  async applyHeartbleed(key, state, logs) {
    return SOLVER_MODULES[key].applyHeartbleed(structuredClone(state), logs)
  }
}

// Only run in a disposable browser worker or standalone CLI process, never the UI realm.
export async function simulate(
  seed = 1,
  limitMs = 600_000,
  progress,
  charisma = 500,
  journal,
  fallbackDelayMs = null,
  topology = "normal",
  targetRule = "depth",
  mazePriority = "standard"
) {
  const scenario = scenarioFor(topology)
  if (!["depth", "focus", "team"].includes(targetRule)) throw Error(`Unknown migration target rule: ${targetRule}`)
  if (!["standard", "pinned"].includes(mazePriority)) throw Error(`Unknown maze priority: ${mazePriority}`)
  if (
    fallbackDelayMs !== null &&
    (!Number.isInteger(fallbackDelayMs) ||
      fallbackDelayMs < 0 ||
      fallbackDelayMs > 6000 ||
      fallbackDelayMs % 1000 !== 0)
  )
    throw new RangeError("Fallback delay must be off or 0–6 whole seconds")
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff)
    throw new RangeError("Seed must be an unsigned 32-bit integer")
  if (!Number.isSafeInteger(limitMs) || limitMs <= 0)
    throw new RangeError("Time limit must be a positive integer in ms")
  if (!Number.isInteger(charisma) || charisma < 1 || charisma > 5000)
    throw new RangeError("Starting charisma must be 1..5000")
  let profile,
    LAB,
    active = true
  const jobs = new Map()
  const events = []
  const counts = {}
  const busy = new Map()
  const workerMs = {}
  const workerDetails = []
  const deadlines = trackDeadlines()
  const timeoutRecords = []
  const fallback = { sent: 0, contributions: 0, moves: 0 }
  const migration = { contributions: 0, moves: 0, assistedMoves: 0, peakCharge: 0 }
  const assisted = new WeakSet()
  const authOverlap = new Map()
  const sync = { staleReads: 0, staleReplies: 0, availabilityMs: 0, availabilityCount: 0 }
  const current = new Map()
  const queues = new Map(),
    executing = new Map()
  let lastWrite
  let failedSessions = [],
    overdueRetryWait = 0
  const adjacentBusyMs = {}
  const wallMs = {
    discovery: 0,
    mazeActive: 0,
    noNeighbor: 0,
    neighborWaiting: 0,
    neighborsBusy: 0,
    neighborBetween: 0,
  }
  const milestones = {}
  const churn = { cycles: 0, restarts: 0, shutdowns: 0, lostWorkers: 0 }
  let now = 0,
    nextPid = 1,
    failure,
    workers = 0,
    discovered = 0,
    nextProgress = 0
  const timers = new MessageChannel()
  const endTurn = () =>
    new Promise((resolve) => {
      timers.port1.onmessage = resolve
      timers.port2.postMessage(null)
    })
  const later = (ms, fn) => events.push({ time: now + Math.max(1, Math.ceil(ms)), fn })
  const alive = (pid) => active && (pid === 1 || jobs.has(pid))
  const sleep = (pid, ms) =>
    new Promise((resolve) =>
      later(ms, () => {
        if (alive(pid)) {
          const task = busy.get(jobs.get(pid)?.port)
          if (task?.migrationTarget) {
            // Upstream charges and may move the neighbor in the continuation of this worker's sleep.
            const server = game.server(task.migrationTarget)
            task.beforeWake = server && { server, depth: server.depth, column: server.leftOffset, at: now }
          }
          resolve()
        }
      })
    )
  const ambient = mulberry32(seed ^ 0x1420fbda)
  let positions = new Map()
  function recordNetwork() {
    const next = new Map(),
      changed = []
    for (const n of game.servers()) {
      if (n.depth == null) continue
      const position = `${n.depth}:${n.leftOffset}`
      next.set(n.hostname, position)
      if (positions.get(n.hostname) !== position)
        changed.push({ host: n.hostname, depth: n.depth, column: n.leftOffset })
    }
    const removed = [...positions.keys()].filter((h) => !next.has(h))
    if (changed.length || removed.length) record("network.positions", { changed, removed })
    positions = next
  }
  const mutation = () => {
    const saved = Math.random
    try {
      Math.random = ambient
      game.tick()
      if (journal) recordNetwork()
      churn.cycles++
    } finally {
      Math.random = saved
    }
    later(game.cycleMs, mutation)
  }
  const scriptRam = (file) => (file === WORKER_SCRIPT ? 14.1 : file === STASIS_SCRIPT ? 13.65 : 0)
  const hostJobs = (h) => [...jobs.values()].filter((j) => j.host === h)
  function record(event, data) {
    const entry = { ms: now, event, ...data }
    journal.push(entry)
    return entry
  }
  const maxRam = (h) => game.server(h)?.maxRam ?? 0
  const used = (h) => (game.server(h)?.blockedRam ?? 0) + hostJobs(h).reduce((a, j) => a + scriptRam(j.file), 0)
  function kill(pid) {
    const { port: cmdPort, file } = jobs.get(pid)
    if (journal) record("process.stop", { pid, host: jobs.get(pid).host, file })
    if (file === WORKER_SCRIPT) {
      const current = busy.get(cmdPort)
      if (current) workerMs[current.kind] = (workerMs[current.kind] ?? 0) + now - current.start
      busy.delete(cmdPort)
    }
    jobs.delete(pid)
  }
  function stopHost(h, reason) {
    if (!active) return
    if (journal) record("host.stop", { host: h, reason })
    if (reason === "Server restarted.") churn.restarts++
    else churn.shutdowns++
    for (const [pid, job] of jobs) {
      if (job.host !== h) continue
      if (job.file === WORKER_SCRIPT) churn.lostWorkers++
      kill(pid)
    }
  }
  const commandPort = (p) => p >= PORT_POOL_START && (p - PORT_POOL_START) % 2 === 0
  const action = (cmd) =>
    cmd.priority ? `reallocP${cmd.priority}` : cmd.type === "auth" && cmd.target === LAB ? "mazeMove" : cmd.type
  // Charge [now, next) to the observed state before executing the event at next.
  function account(dt) {
    if (!dt) return
    const waitingHosts = new Set()
    for (const job of jobs.values()) if (job.metrics && job.waiting && !busy.has(job.port)) waitingHosts.add(job.host)
    let activeMaze = false,
      adjacent = false,
      waiting = false,
      between = false
    for (const job of jobs.values()) {
      if (!job.metrics) continue
      const m = job.metrics
      const task = busy.get(job.port)
      if (task?.authStats) {
        const stats = task.authStats
        stats.activeMs += dt
        if (
          task.server &&
          game.server(task.target) === task.server &&
          task.server.serversOnNetwork.some((host) => waitingHosts.has(host))
        ) {
          stats.overlapMs += dt
          if (!task.hadOverlap) {
            task.hadOverlap = true
            stats.withOverlap++
          }
        }
      }
      m.liveMs += dt
      if (task) m.actions[task.kind] = (m.actions[task.kind] ?? 0) + dt
      else if (job.waiting) m.waitMs += dt
      else m.betweenMs += dt
      if (task?.lab) activeMaze = true
      if (
        milestones.labDiscovered != null &&
        (job.host === LAB || game.server(job.host).serversOnNetwork.includes(LAB))
      ) {
        adjacent = true
        if (!task && job.waiting) waiting = true
        if (!task && !job.waiting) between = true
      }
    }
    const phase =
      milestones.labDiscovered == null
        ? "discovery"
        : activeMaze
          ? "mazeActive"
          : !adjacent
            ? "noNeighbor"
            : waiting
              ? "neighborWaiting"
              : between
                ? "neighborBetween"
                : "neighborsBusy"
    wallMs[phase] += dt
    if (phase === "neighborsBusy") {
      for (const job of jobs.values()) {
        if (!job.metrics || (job.host !== LAB && !game.server(job.host).serversOnNetwork.includes(LAB))) continue
        const { kind } = busy.get(job.port)
        adjacentBusyMs[kind] = (adjacentBusyMs[kind] ?? 0) + dt
      }
    }
  }
  const port = {
    clear: (p) => new game.PortHandle(p).clear(),
    peek: (p) => new game.PortHandle(p).peek(),
    read(p) {
      const raw = new game.PortHandle(p).read()
      if (raw !== "NULL PORT DATA" && commandPort(p)) {
        const cmd = JSON.parse(raw)
        const lab = cmd.target === LAB && ["auth", "labreport", "labradar"].includes(cmd.type)
        if (lab) milestones.firstLabCommand ??= now
        const task = { kind: action(cmd), start: now, lab }
        if (cmd.type === "migrate") {
          task.migrationTarget = cmd.target
          task.fallback = cmd.fallback
        }
        if (task.kind === "auth") {
          task.target = cmd.target
          task.server = game.server(cmd.target)
          const model = task.server?.modelId ?? "(unavailable)"
          task.authStats = authOverlap.get(model) ?? { commands: 0, withOverlap: 0, activeMs: 0, overlapMs: 0 }
          task.authStats.commands++
          authOverlap.set(model, task.authStats)
        }
        busy.set(p, task)
      }
      return raw
    },
    nextWrite: (p) => new game.PortHandle(p).nextWrite(),
    write(p, raw) {
      const evicted = new game.PortHandle(p).write(raw)
      if (commandPort(p)) {
        const cmd = JSON.parse(raw)
        const k = action(cmd)
        if (cmd.fallback) fallback.sent++
        counts[k] = (counts[k] ?? 0) + 1
      } else if (p > PORT_POOL_START && busy.has(p - 1) && JSON.parse(raw).type.endsWith("Result")) {
        const { kind, start, migrationTarget, fallback: isFallback, beforeWake } = busy.get(p - 1)
        if (migrationTarget && JSON.parse(raw).success) {
          migration.contributions++
          if (isFallback) fallback.contributions++
          const server = game.server(migrationTarget)
          const charge = game.migrationCharge(migrationTarget)
          migration.peakCharge = Math.max(migration.peakCharge, charge === 0 ? 1 : charge)
          if (beforeWake?.at === now && server === beforeWake.server && server) {
            if (server.depth !== beforeWake.depth || server.leftOffset !== beforeWake.column) {
              migration.moves++
              if (isFallback) fallback.moves++
              else if (assisted.has(server)) migration.assistedMoves++
              if (journal)
                record("migration.move", {
                  target: migrationTarget,
                  fromDepth: beforeWake.depth,
                  toDepth: server.depth,
                  fromColumn: beforeWake.column,
                  toColumn: server.leftOffset,
                  workerPresent: hostJobs(migrationTarget).some((j) => j.file === WORKER_SCRIPT),
                  finisher: isFallback ? "fallback" : "ordinary",
                  priorFallback: assisted.has(server),
                })
            }
            if (!charge) assisted.delete(server)
            else if (isFallback) assisted.add(server)
          }
        }
        workerMs[kind] = (workerMs[kind] ?? 0) + now - start
        busy.delete(p - 1)
      }
      return evicted
    },
  }
  function hostFiles(host) {
    const server = game.server(host)
    if (!server) throw Error(`File access on offline host: ${host}`)
    return server.files
  }

  function nsFor(host, pid, args) {
    const { dnet, check } = game.apiFor(host, pid)
    const nextMutation = dnet.nextMutation
    dnet.nextMutation = () =>
      new Promise((resolve) =>
        nextMutation().then(() => {
          if (alive(pid)) resolve()
        })
      )
    const authTime = (details, threads, player, correct) =>
      game.calculateAuthenticationTime(details, player, threads, correct)
    const exec = (file, target, threads, ...args) => {
      const entry =
        file === WORKER_SCRIPT
          ? worker
          : file === STASIS_SCRIPT
            ? stasis
            : file === MUTATION_WATCHER_SCRIPT
              ? watcher
              : null
      if (!entry || threads !== 1) throw Error(`Unsupported exec: ${file}, threads=${threads}`)
      if (
        target !== "home" &&
        (!check(target, true) || !hostFiles(target).has(file) || maxRam(target) - used(target) < scriptRam(file))
      )
        return 0
      const child = ++nextPid
      const job = { host: target, file, args, port: args[1], waiting: false }
      jobs.set(child, job)
      if (file === STASIS_SCRIPT) executing.set(child, executing.get(pid))
      if (journal) record("process.start", { pid: child, host: target, file, port: job.port })
      if (file === WORKER_SCRIPT) {
        job.metrics = { pid: child, host: target, liveMs: 0, waitMs: 0, betweenMs: 0, actions: {} }
        workerDetails.push(job.metrics)
        workers++
        const depth = game.server(target).depth
        milestones[`depth${depth}`] ??= now
      }
      later(
        1,
        () =>
          alive(child) &&
          entry(nsFor(target, child, args))
            .catch((err) => {
              failure = err
            })
            .finally(() => {
              if (jobs.delete(child) && journal) record("process.exit", { pid: child, host: target, file })
            })
      )
      return child
    }
    return {
      port: {
        ...port,
        clear(p) {
          const queue = queues.get(p)
          if (journal && queue?.length) record("queue.clear", { host, pid, port: p, ids: queue.map((w) => w.id) })
          queues.delete(p)
          port.clear(p)
        },
        read(p) {
          const raw = port.read(p)
          if (commandPort(p) && raw !== "NULL PORT DATA") {
            const id = queues.get(p)?.shift()?.id
            executing.set(pid, id)
            if (id && current.get(host) !== id) sync.staleReads++
            if (journal) record("command.read", { id, pid, host, port: p, payload: JSON.parse(raw) })
          }
          return raw
        },
        write(p, raw) {
          const evicted = port.write(p, raw)
          if (p >= PORT_POOL_START) {
            const payload = JSON.parse(raw)
            if (commandPort(p)) {
              const q = queues.get(p) ?? []
              if (evicted !== null && evicted !== undefined && q.length) {
                const lost = q.shift()
                if (journal) record("queue.evict", { port: p, id: lost.id })
              }
              lastWrite = journal ? record("command.write", { pid, host, port: p, payload }) : {}
              q.push(lastWrite)
              queues.set(p, q)
            } else {
              const id = executing.get(pid)
              if (id && payload.type.endsWith("Result") && current.get(host) !== id) sync.staleReplies++
              if (journal) record("worker.reply", { id, pid, host, port: p, payload })
              if (payload.type.endsWith("Result")) executing.delete(pid)
            }
          }
          return evicted
        },
        nextWrite: (p) => {
          const job = jobs.get(pid)
          if (job?.metrics && p === job.port) {
            job.waiting = true
            job.waitSince = now
            if (journal) record("worker.wait", { pid, host, port: p })
          }
          return new Promise((resolve) =>
            port.nextWrite(p).then(() => {
              if (job?.metrics && p === job.port) job.waiting = false
              if (alive(pid)) resolve()
            })
          )
        },
      },
      pid,
      args,
      dnet,
      sleep: (ms) => sleep(pid, ms),
      exec,
      formulas: { dnet: { getAuthenticateTime: authTime, getHeartbleedTime: (d) => 1.5 * authTime(d) } },
      getPlayer: () => game.Player,
      getHostname: () => host,
      run: (f, t, ...a) => exec(f, host, t, ...a),
      print() {},
      atExit() {},
      getServerMaxRam: maxRam,
      getServerUsedRam: used,
      getScriptRam: (f, h = host) => (game.server(h)?.files.has(f) ? scriptRam(f) : 0),
      scriptRunning: (f, h) => hostJobs(h).some((j) => j.file === f),
      isRunning: (id, h, ...a) =>
        typeof id === "number"
          ? jobs.has(id)
          : hostJobs(h).some((j) => j.file === id && j.args.length === a.length && j.args.every((v, i) => v === a[i])),
      scriptKill(f, h) {
        for (const [child, j] of jobs) if (j.host === h && j.file === f) kill(child)
      },
      read: (f) => hostFiles(host).get(f) ?? "",
      write: (f, s) => hostFiles(host).set(f, s),
      fileExists: (f, h = host) => game.server(h)?.files.has(f) ?? false,
      ls: (h, filter = "") =>
        [...hostFiles(h).keys(), ...(game.server(h).caches ?? [])].filter((f) => f.includes(filter)),
      scp(f, h, src) {
        if (!game.server(src)?.files.has(f) || !check(h, false)) return false
        hostFiles(h).set(f, hostFiles(src).get(f))
        return true
      },
    }
  }

  const OriginalDate = Date,
    originalRandom = Math.random
  const snapshot = (status = "running") => {
    const times = { ...workerMs }
    for (const { kind, start } of busy.values()) times[kind] = (times[kind] ?? 0) + now - start
    return {
      scenario,
      policy: "pull",
      mazePriority,
      limitMs,
      topology,
      networkDepth: profile.rows,
      targetRule,
      fallbackDelayMs,
      revision: game.revision,
      startingCharisma: charisma,
      charisma: game.Player.skills.charisma,
      churn: { ...churn },
      seed,
      status,
      elapsedMs: now,
      analysis: {
        migration: { ...migration },
        fallback: { ...fallback },
        authOverlap: Object.fromEntries([...authOverlap].map(([model, stats]) => [model, { ...stats }])),
        sync: { ...sync },
        deadlines: deadlines.snapshot(Date.now()),
        timeoutRecords: [...timeoutRecords],
        solverFailures: failedSessions.map(({ host, session, solverId, reason }) => ({
          host,
          session,
          solverId,
          reason,
        })),
        overdueRetryWait,
        wallMs: { ...wallMs },
        adjacentBusyMs: { ...adjacentBusyMs },
        workers: workerDetails.map((m) => ({ ...m, actions: { ...m.actions } })),
      },
      workers,
      discovered,
      milestones: { ...milestones },
      commands: { ...counts },
      workerMs: times,
    }
  }
  function grid() {
    const rows = Array.from({ length: profile.rows }, () => Array(profile.cols).fill(" "))
    for (const n of game.servers()) {
      if (!n.isStationary && n.hostname !== "home")
        rows[n.depth][n.leftOffset] = hostJobs(n.hostname).some((j) => j.file === WORKER_SCRIPT)
          ? n.hasStasisLink
            ? "S"
            : "W"
          : n.hasAdminRights
            ? "+"
            : "."
    }
    return rows.map((r, i) => `Depth ${i}  |${r.join(" ")}|`).join("\n")
  }
  try {
    globalThis.Date = class extends OriginalDate {
      constructor(...args) {
        super(...(args.length ? args : [1_000_000 + now]))
      }
      static now() {
        return 1_000_000 + now
      }
    }
    Math.random = mulberry32(seed)
    profile = game.startGame({ alive, sleep, stopHost }, charisma, topologies.indexOf(topology))
    LAB = profile.lab
    if (journal) {
      record("run.start", {
        seed,
        scenario,
        policy: "pull",
        mazePriority,
        topology,
        networkDepth: profile.rows,
        targetRule,
        fallbackDelayMs,
        revision: game.revision,
        startingCharisma: charisma,
        limitMs,
        lab: LAB,
      })
      recordNetwork()
    }
    for (const f of [...WORKER_SCP_FILES, STASIS_SCRIPT]) hostFiles("home").set(f, "")
    Math.random = mulberry32(seed ^ 0x66cafa93)
    later(game.cycleMs, mutation)
    const ns = nsFor("home", 1, [])
    runCoordinator(ns, {
      fallbackDelayMs: fallbackDelayMs ?? undefined,
      fallbackTargetRule: targetRule,
      mazeFirstWhenLinked: mazePriority === "pinned",
      onDeadlineEvent(id, commandType, event, at, track) {
        deadlines.observe(id, commandType, event, at)
        if (event === "dispatched") {
          current.set(track.workerHost, id)
          if (lastWrite) {
            lastWrite.id = id
            lastWrite.recipient = track.workerHost
            lastWrite = undefined
          }
          const job = hostJobs(track.workerHost).find((j) => j.file === WORKER_SCRIPT)
          if (job?.waiting && job.waitSince !== undefined) {
            sync.availabilityMs += now - job.waitSince
            sync.availabilityCount++
            job.waitSince = undefined
          }
        } else if (event === "completed" || event === "abandoned") {
          if (current.get(track.workerHost) === id) current.delete(track.workerHost)
        }
        if (!journal && event !== "timed_out") return
        const info = {
          id,
          commandType,
          command: track.command,
          host: track.workerHost,
          target: track.targetHost,
          dispatchMs: now + (track.dispatchedAt - at),
          deadlineMs: now + (track.currentDeadlineAt - at),
        }
        if (event === "timed_out") {
          const job = hostJobs(track.workerHost).find((j) => j.file === WORKER_SCRIPT)
          const failure = {
            ...info,
            ms: now,
            workerLive: !!job,
            workerEstimate: track.workerDeadlineAt !== null,
            activeTask: job ? (busy.get(job.port)?.kind ?? null) : null,
          }
          timeoutRecords.push(failure)
          if (journal) record(event, failure)
        } else if (journal) record(event, info)
      },
      solverBridge: new LocalSolvers(ns),
      onError: (msg) => {
        throw Error(msg)
      },
      onProgress(snap) {
        // The archive is cumulative and keyed by host/session. Replace, don't append per tick.
        failedSessions = snap.failedSessions
        overdueRetryWait = snap.targets.filter(
          (t) => t.status === "retry_wait" && t.retryAt != null && t.retryAt <= Date.now()
        ).length
        discovered = snap.targets.length
        if (milestones.labDiscovered === undefined && snap.targets.some((t) => t.host === LAB)) {
          milestones.labDiscovered = now
          if (journal) record("lab.discovered", { host: LAB })
        }
        if (progress && now >= nextProgress) {
          progress(snapshot(), grid())
          nextProgress = now + 5000
        }
      },
    }).catch((err) => {
      failure = err
    })
    for (;;) {
      // Flush all promise continuations before advancing to the next virtual timestamp.
      await endTurn()
      if (failure) throw failure
      const solved = game.server(LAB).hasAdminRights
      if (solved || (now >= limitMs && !events.some((e) => e.time === now))) {
        const result = snapshot(solved ? "solved" : "timeout")
        if (journal) record("run.end", { status: result.status })
        progress?.(result, grid())
        return result
      }
      if (!events.length) throw Error("Simulation deadlock: no scheduled events")
      const next = Math.min(limitMs, ...events.map((e) => e.time))
      account(next - now)
      now = next
      // FIFO even for simultaneous events: drain one script's microtasks before
      // waking the next script, independent of the host engine's Promise ordering.
      const index = events.findIndex((e) => e.time === now)
      if (index >= 0) events.splice(index, 1)[0].fn()
    }
  } catch (error) {
    if (journal) record("run.error", { message: String(error) })
    throw error
  } finally {
    timers.port1.close()
    timers.port2.close()
    active = false
    globalThis.Date = OriginalDate
    Math.random = originalRandom
  }
}
