import { build } from "esbuild"
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"
import { dnetGameEsbuild } from "../../build/dnetGame.mjs"
import { trackDeadlines } from "./crawlDeadlines.mjs"

const { outputFiles } = await build({
  stdin: {
    contents: `export { simulate } from "./crawlSim.mjs"; export { scheduleRetries } from "../../src/dnet/engine/coordinator.ts"`,
    resolveDir: fileURLToPath(new URL(".", import.meta.url)),
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  plugins: [dnetGameEsbuild],
})
const { simulate, scheduleRetries } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`
)
const args = process.argv.slice(2)
if (args[0] === "--test") {
  const timedOut = { status: "exhausted", retryAt: 20000, solverState: { stale: true } }
  const targets = new Map([["neighbor", timedOut]])
  const notes = []
  for (const now of [0, 19999, 20000, 20001]) {
    scheduleRetries(targets, { append: (note) => notes.push(note) }, now)
    assert.equal(timedOut.status, now < 20000 ? "retry_wait" : "queued")
  }
  assert.equal(timedOut.solverState, null)
  assert.equal(notes.length, 1)
  const deadlines = trackDeadlines()
  deadlines.observe("node#1", "auth", "extended", 1000)
  deadlines.observe("node#1", "auth", "extended", 122000)
  assert.equal(deadlines.snapshot(123000).commands[0].afterExtensionMs, 122000)
  deadlines.observe("node#1", "auth", "completed", 124000)
  deadlines.observe("node#2", "probe", "timed_out", 125000)
  assert.deepEqual(deadlines.snapshot(150000), {
    timeouts: 1,
    commands: [
      {
        id: "node#1",
        commandType: "auth",
        extensions: 2,
        outcome: "completed",
        afterExtensionMs: 123000,
      },
    ],
  })
  const journal = []
  for (const [tier, depth] of [
    ["cruel", 12],
    ["merciless", 19],
    ["uber", 23],
    ["eternal", 29],
    ["endless", 31],
    ["final", 36],
    ["bonus", 36],
    ["normal", 7],
  ]) {
    const r = await simulate(1, 1, undefined, 500, undefined, null, tier)
    assert.equal(r.networkDepth, depth)
    assert.equal(r.scenario, `${tier}-v2`)
  }
  const result = await simulate(1, undefined, undefined, 500, journal)
  assert.equal(journal[0].event, "run.start")
  assert.equal(journal.at(-1).event, "run.end")
  assert.ok(journal.every((e, i) => !i || e.ms >= journal[i - 1].ms))
  assert.equal(result.analysis.deadlines.timeouts, 0)
  assert.equal(result.analysis.sync.staleReads, 0)
  assert.equal(result.analysis.sync.staleReplies, 0)
  assert.deepEqual(result.analysis.fallback, { sent: 0, contributions: 0, moves: 0 })
  const permits = new Set(),
    ids = new Set()
  for (const e of journal) {
    if (e.event === "process.start" && e.port) permits.delete(e.port)
    if (e.event === "worker.reply" && e.payload.type === "available") permits.add(e.port - 1)
    if (e.event === "command.write" && e.id) {
      assert.ok(permits.delete(e.port), `unsolicited ${e.id}`)
      assert.ok(Number.isSafeInteger(e.payload.commandId) && !ids.has(e.payload.commandId))
      ids.add(e.payload.commandId)
    }
    if (e.event === "worker.reply" && (e.payload.type === "deadline" || e.payload.type.endsWith("Result")))
      assert.ok(ids.has(e.payload.commandId))
  }
  assert.equal(result.status, "solved")
  assert.ok(result.churn.lostWorkers > 0 && result.churn.restarts > 0 && result.churn.shutdowns > 0)
  assert.ok(result.commands.spawn > 0 && result.commands.mazeMove > 0)
  assert.ok(result.milestones.labDiscovered < result.elapsedMs)
  const sum = (values) => values.reduce((a, b) => a + b, 0)
  const overlap = Object.values(result.analysis.authOverlap)
  assert.equal(sum(overlap.map((m) => m.activeMs)), result.workerMs.auth)
  assert.equal(
    sum(overlap.map((m) => m.commands)),
    journal.filter(
      (e) => e.event === "command.read" && e.payload.type === "auth" && e.payload.target !== journal[0].lab
    ).length
  )
  assert.ok(overlap.some((m) => m.overlapMs > 0))
  assert.ok(overlap.every((m) => m.withOverlap <= m.commands && m.overlapMs <= m.activeMs))
  assert.equal(sum(Object.values(result.analysis.wallMs)), result.elapsedMs)
  assert.equal(result.analysis.wallMs.discovery, result.milestones.labDiscovered)
  assert.ok(sum(Object.values(result.analysis.adjacentBusyMs)) >= result.analysis.wallMs.neighborsBusy)
  for (const [kind, ms] of Object.entries(result.analysis.adjacentBusyMs)) assert.ok(ms <= result.workerMs[kind])
  assert.ok(result.analysis.wallMs.mazeActive > 0)
  assert.ok(result.analysis.workers.some((w) => w.waitMs > 0))
  for (const w of result.analysis.workers)
    assert.equal(w.liveMs, w.waitMs + w.betweenMs + sum(Object.values(w.actions)))
  for (const [kind, ms] of Object.entries(result.workerMs))
    assert.equal(sum(result.analysis.workers.map((w) => w.actions[kind] ?? 0)), ms, kind)
  const early = await simulate(1, 1)
  assert.equal(early.analysis.wallMs.discovery, 1)
  assert.equal(early.milestones.firstLabCommand, undefined)
  assert.deepEqual(await simulate(1), result)
  assert.equal((await simulate(1, result.elapsedMs)).status, "solved")
  const cutoff = await simulate(1, result.elapsedMs - 1)
  assert.equal(cutoff.status, "timeout")
  assert.equal(cutoff.elapsedMs, result.elapsedMs - 1)
  assert.equal(cutoff.milestones.labDiscovered, result.milestones.labDiscovered)
  assert.notDeepEqual((await simulate(2)).milestones, result.milestones)
  // The baseline crashed when this hostname returned with a different solver model.
  assert.equal((await simulate(54)).status, "solved")
  if (result.revision === "1da7316ffd9d") {
    const standard = [],
      pinned = []
    const control = await simulate(18, undefined, undefined, 500, standard)
    const preferred = await simulate(18, undefined, undefined, 500, pinned, null, "normal", "depth", "pinned")
    const firstLink = standard.find(
      (e) => e.event === "worker.reply" && e.payload.type === "stasisResult" && e.payload.success
    )
    assert.ok(firstLink)
    const beforeLink = (j) => j.filter((e) => e.event === "command.write" && e.ms < firstLink.ms)
    assert.deepEqual(beforeLink(pinned), beforeLink(standard))
    assert.equal(preferred.status, "solved")
    assert.ok(preferred.elapsedMs < control.elapsedMs)
  }
  for (const [delay, rule] of [
    [0, "depth"],
    [6000, "depth"],
    [0, "team"],
  ]) {
    const trace = []
    const variant = await simulate(1, undefined, undefined, 500, trace, delay, "normal", rule)
    const since = new Map()
    const active = new Map()
    let peak = 0,
      sent = 0,
      successes = 0
    for (const e of trace) {
      if (e.event === "worker.reply" && e.payload.type === "available" && !since.has(e.host)) since.set(e.host, e.ms)
      if (e.event === "command.write" && e.payload.fallback) {
        assert.ok(!active.has(e.recipient))
        for (const a of active.values()) assert.equal(a.target, e.payload.target)
        assert.ok(e.ms - since.get(e.recipient) >= delay)
        active.set(e.recipient, { target: e.payload.target, id: e.payload.commandId })
        peak = Math.max(peak, active.size)
        sent++
      }
      if (e.event === "command.write" && e.payload.type !== "probe") since.delete(e.recipient)
      if (
        e.event === "worker.reply" &&
        e.payload.type === "migrateResult" &&
        e.payload.commandId === active.get(e.host)?.id
      ) {
        if (e.payload.success) successes++
        active.delete(e.host)
      }
      if (e.event === "process.stop" && e.file === "dnet/worker/main.js") {
        since.delete(e.host)
        active.delete(e.host)
      }
    }
    assert.ok(sent > 0)
    assert.equal(peak, rule === "team" ? 3 : 1)
    assert.equal(variant.analysis.fallback.sent, sent)
    assert.equal(variant.analysis.fallback.contributions, successes)
    assert.ok(variant.analysis.fallback.moves <= successes)
  }
  console.log(
    "Passed: replay, seed variation, restarts, shutdowns, worker loss, expansion, maze exit, and unsolved time limit."
  )
} else {
  if (args.length > 7)
    throw Error(
      "Usage: crawlCli.mjs [seed [limitMs [startingCharisma [off|fallbackDelaySeconds [topology [depth|focus|team [standard|pinned]]]]]]]"
    )
  const [seed, limit, charisma] = args.slice(0, 3).map(Number)
  const delay = args[3] === undefined || args[3] === "off" ? null : Number(args[3]) * 1000
  const result = await simulate(seed, limit, undefined, charisma, undefined, delay, args[4], args[5], args[6])
  console.log(JSON.stringify(result, null, 2))
  if (result.status !== "solved") process.exitCode = 1
}
