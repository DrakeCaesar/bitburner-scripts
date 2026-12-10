import { NS } from "@ns"
import { getFactionInvitationStatus, joinWorthyFactionInvitations } from "../libraries/factionInvites.js"
import { writeReport } from "../libraries/orchestrator/state.js"

/**
 * Orchestrator task: accept faction invitations that are worth it, then exit.
 *
 * Worth it means the same thing as everywhere else in the repo (libraries/factionInvites.ts): the
 * faction still sells an augmentation we do not own, and joining does not lock us out of a current
 * or pending faction that does.
 */
export async function main(ns: NS): Promise<void> {
  ns.disableLog("ALL")

  const joined = joinWorthyFactionInvitations(ns)
  const player = ns.getPlayer()
  const pending = ns.singularity.checkFactionInvitations()

  const lines = [`member of ${player.factions.length} faction${player.factions.length === 1 ? "" : "s"}`]
  for (const faction of pending) {
    const status = getFactionInvitationStatus(ns, faction, player.factions, pending)
    lines.push(`skipped invite ${faction}: ${status.reason}`)
  }

  writeReport(ns, "factions", {
    at: Date.now(),
    lines,
    events: joined.map((faction) => `Joined ${faction}`),
  })
}
