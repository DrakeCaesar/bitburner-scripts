import { build } from "esbuild"
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"
import { dnetGameEsbuild } from "../../build/dnetGame.mjs"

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
  const result = await simulate(1)
  assert.equal(result.status, "solved")
  assert.ok(result.churn.lostWorkers > 0 && result.churn.restarts > 0 && result.churn.shutdowns > 0)
  assert.ok(result.commands.spawn > 0 && result.commands.mazeMove > 0)
  assert.ok(result.milestones.labDiscovered < result.elapsedMs)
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
