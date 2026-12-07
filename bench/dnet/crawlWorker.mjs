import { simulate, scenario } from "./crawlSim.mjs"
import { revision } from "virtual:dnet-game"

onmessage = async ({ data: { seed, charisma, batch } }) => {
  try {
    if (batch) postMessage(await simulate(seed, undefined, undefined, charisma))
    else await simulate(seed, undefined, (result, grid) => postMessage({ ...result, grid }), charisma)
  } catch (error) {
    postMessage({ seed, scenario, revision, startingCharisma: charisma, status: "error", message: String(error) })
  }
}
