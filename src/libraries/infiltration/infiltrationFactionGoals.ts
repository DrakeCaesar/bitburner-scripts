import type { FactionName, NS } from "@ns"
import { getPreferredFactionForInfiltrationRep, getPreferredFactionForRep } from "../factionWork.js"
import { getActiveMegacorp } from "../megacorpWork.js"
import {
  isInfiltrationMoneyMode,
  isInfiltrationReputationMode,
  type InfiltrationRewardGoal,
} from "./infiltrationTargets.js"

/**
 * Infiltration reward order:
 * 1. Pre-favor augment rep, then cash for that augment (repeat lowest rep req first)
 * 2. Donation favor rep (factions with unowned post-favor augments only)
 * 3. Post-favor augment rep, then cash for that augment (repeat lowest rep req first)
 * 4. NeuroFlux Governor rep, then cash for the next level
 *
 * When grinding rep and installed favor meets the donation threshold, sell then donate
 * may beat trading rep directly. Donation requires installed favor, not banked favor gain.
 *
 * The `rep` script arg spends reputation instead of taking cash: it trades to a joined faction that
 * still has a rep gate to clear, and when none is left the work moves to megacorp company rep
 * (`isInfiltrationAugmentUnlockPhase`) so new factions — and their augments — become available. The
 * run sells its reward during that phase rather than trading to a faction the victory screen cannot
 * even list.
 */
export function getInfiltrationRewardGoal(ns: NS): InfiltrationRewardGoal {
  if (isInfiltrationMoneyMode(ns)) return "money"
  if (isInfiltrationReputationMode(ns)) return getInfiltrationTradeFaction(ns) != null ? "reputation" : "money"
  return getPreferredFactionForInfiltrationRep(ns) != null ? "reputation" : "money"
}

/** Rep sink inside a joined faction: the plan's target, else a faction with an unmet augment rep gate. */
function getJoinedRepFaction(ns: NS): FactionName | null {
  return getPreferredFactionForInfiltrationRep(ns) ?? getPreferredFactionForRep(ns, "augments")
}

/**
 * Faction that receives infiltration rep: a joined faction with a rep gate left, else null. Rep mode
 * never trades to a faction that is not in the victory screen's list — the trade control only offers
 * joined factions, so an unjoined name would be a value the dropdown cannot show. Null means the run
 * sells while `isInfiltrationAugmentUnlockPhase` puts the work on megacorp company rep instead.
 */
export function getInfiltrationTradeFaction(ns: NS): FactionName | null {
  return getJoinedRepFaction(ns)
}

/**
 * `rep` mode with no joined faction left to spend reputation on: unlocking more factions is the only
 * thing that leads to new augments, so the run's work switches to the megacorp company-rep path.
 */
export function isInfiltrationAugmentUnlockPhase(ns: NS): boolean {
  if (!isInfiltrationReputationMode(ns)) return false
  return getJoinedRepFaction(ns) == null && getActiveMegacorp(ns) != null
}
