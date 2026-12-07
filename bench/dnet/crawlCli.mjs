import { build } from "esbuild"
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"
import { dnetGameEsbuild } from "../../build/dnetGame.mjs"
import { trackDeadlines } from "./crawlDeadlines.mjs"

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL("./crawlSim.mjs", import.meta.url))],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  plugins: [dnetGameEsbuild],
})
const { simulate } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`
)
const args = process.argv.slice(2)
if (args[0] === "--test") {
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
  const result = await simulate(1, undefined, undefined, 500, journal)
  assert.equal(journal[0].event, "run.start")
  assert.equal(journal.at(-1).event, "run.end")
  assert.ok(journal.every((e, i) => !i || e.ms >= journal[i - 1].ms))
  assert.equal(result.analysis.deadlines.timeouts, 0)
  assert.equal(result.analysis.sync.staleReads, 0)
  assert.equal(result.analysis.sync.staleReplies, 0)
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
  console.log(
    "Passed: replay, seed variation, restarts, shutdowns, worker loss, expansion, maze exit, and unsolved time limit."
  )
} else {
  if (args.length > 3) throw Error("Usage: crawlCli.mjs [seed [limitMs [startingCharisma]]]")
  const [seed, limit, charisma] = args.map(Number)
  const result = await simulate(seed, limit, undefined, charisma)
  console.log(JSON.stringify(result, null, 2))
  if (result.status !== "solved") process.exitCode = 1
}
