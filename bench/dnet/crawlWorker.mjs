import { simulate, scenario } from "./crawlSim.mjs"
import { revision } from "virtual:dnet-game"
import { saveJournal } from "./crawlTraceStore.mjs"

onmessage = async ({ data: { seed, charisma, batch, batchId } }) => {
  const journal = []
  let result, grid
  try {
    result = await simulate(
      seed,
      undefined,
      batch
        ? undefined
        : (r, g) => {
            if (r.status === "running") postMessage({ ...r, grid: g })
            else grid = g
          },
      charisma,
      journal
    )
  } catch (error) {
    result = {
      seed,
      policy: "pull",
      scenario,
      revision,
      startingCharisma: charisma,
      status: "error",
      message: String(error),
    }
  }
  const key = [batchId, seed, "pull"]
  try {
    await saveJournal(
      key,
      {
        batchId,
        seed,
        policy: "pull",
        scenario,
        revision,
        startingCharisma: charisma,
        status: result.status,
        message: result.message,
        elapsedMs: result.elapsedMs,
      },
      journal
    )
    result.traceKey = key
  } catch (error) {
    result.traceError = String(error)
  }
  postMessage({ ...result, grid })
}
