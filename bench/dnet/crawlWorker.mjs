import { simulate } from "./crawlSim.mjs"

onmessage = async ({ data: { seed, charisma, batch } }) => {
  try {
    if (batch) postMessage(await simulate(seed, undefined, undefined, charisma))
    else await simulate(seed, undefined, (result, grid) => postMessage({ ...result, grid }), charisma)
  } catch (error) {
    postMessage({ seed, status: "error", message: String(error) })
  }
}
