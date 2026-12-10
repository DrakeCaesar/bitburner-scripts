import { NS } from "@ns"
import { purchaseAugmentations } from "../libraries/augmentations.js"
import { writeReport } from "../libraries/orchestrator/state.js"

/**
 * Orchestrator task: buy the planned augmentations, top up with NeuroFlux, and ask before installing.
 *
 * The supervisor runs this when the planner reports `buyNow`. Buying and the install prompt are
 * `purchaseAugmentations` (the same path as buyAugments.js); answering yes installs and restarts
 * orchestrator.js. Answering no leaves the augmentations queued and the orchestrator carries on —
 * the planner asks again once a new set is ready.
 */
export async function main(ns: NS): Promise<void> {
  ns.disableLog("ALL")
  const queuedBefore = queuedCount(ns)
  writeReport(ns, "buyAugs", { at: Date.now(), lines: ["buying augmentations, waiting for install answer"] })

  await purchaseAugmentations(ns, true)

  const queued = queuedCount(ns)
  const bought = queued - queuedBefore
  writeReport(ns, "buyAugs", {
    at: Date.now(),
    lines: [`${queued} augmentation${queued === 1 ? "" : "s"} queued, install declined`],
    events: bought > 0 ? [`Bought ${bought} augmentation${bought === 1 ? "" : "s"} (install declined)`] : [],
  })
}

function queuedCount(ns: NS): number {
  return ns.singularity.getOwnedAugmentations(true).length - ns.singularity.getOwnedAugmentations(false).length
}
