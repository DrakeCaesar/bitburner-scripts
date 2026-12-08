import { simulate, scenarioFor } from "./crawlSim.mjs"
import { revision } from "virtual:dnet-game"
import { saveJournal } from "./crawlTraceStore.mjs"

onmessage = async ({
  data: {
    seed,
    charisma,
    batch,
    batchId,
    fallbackDelayMs = null,
    topology = "normal",
    targetRule = "depth",
    limitMs = 600000,
    mazePriority = "standard",
  },
}) => {
  const scenario = scenarioFor(topology)
  const journal = []
  let result, grid
  try {
    result = await simulate(
      seed,
      limitMs,
      batch
        ? undefined
        : (r, g) => {
            if (r.status === "running") postMessage({ ...r, topology, targetRule, fallbackDelayMs, grid: g })
            else grid = g
          },
      charisma,
      journal,
      fallbackDelayMs,
      topology,
      targetRule,
      mazePriority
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
  Object.assign(result, { topology, targetRule, fallbackDelayMs, limitMs, mazePriority })
  const key = [
    batchId,
    seed,
    `${scenario} · ${limitMs / 60000} min · pull · ${mazePriority} maze · ${targetRule} · fallback ${fallbackDelayMs === null ? "off" : `${fallbackDelayMs / 1000} s`}`,
  ]
  try {
    await saveJournal(
      key,
      {
        batchId,
        limitMs,
        mazePriority,
        seed,
        policy: "pull",
        fallbackDelayMs,
        topology,
        targetRule,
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
