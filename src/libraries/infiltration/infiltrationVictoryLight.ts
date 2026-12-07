import type { FactionName, NS } from "@ns"
import { waitForCityNavigationReady } from "./infiltrationNavigation.js"
import { domDocument } from "../domAccess.js"

const VICTORY_TITLE = "Infiltration successful!"
/** The Select's menu renders synchronously on click; the loop only guards a slow commit. */
const FACTION_MENU_POLL_MS = 0
const FACTION_MENU_POLLS = 200

function normalizeText(text: string): string {
  return text.replace(/\s+/g, " ").trim()
}

export function isInfiltrationVictoryScreen(): boolean {
  for (const heading of Array.from(domDocument().querySelectorAll("h4"))) {
    if (normalizeText(heading.textContent ?? "") === VICTORY_TITLE) {
      return true
    }
  }
  return false
}

function findVictoryRoot(): Element | null {
  for (const heading of Array.from(domDocument().querySelectorAll("h4"))) {
    if (normalizeText(heading.textContent ?? "") !== VICTORY_TITLE) continue
    return heading.closest(".MuiPaper-root")
  }
  return null
}

function findVictoryButtonByTextPrefix(prefix: string): HTMLButtonElement | null {
  const root = findVictoryRoot()
  const buttons = root
    ? Array.from(root.querySelectorAll("button"))
    : Array.from(domDocument().querySelectorAll("button"))

  for (const button of buttons) {
    if (normalizeText(button.textContent ?? "").startsWith(prefix)) {
      return button
    }
  }
  return null
}

function clickVictoryButton(prefix: string): { ok: boolean; detail: string } {
  const button = findVictoryButtonByTextPrefix(prefix)
  if (!button) {
    return { ok: false, detail: `${prefix} button not found` }
  }
  if (button.disabled) {
    return { ok: false, detail: `${prefix} button disabled` }
  }

  button.click()
  return { ok: true, detail: prefix }
}

/** Always sell infiltration rewards for cash (no faction rep trade). */
export async function collectInfiltrationVictoryRewardMoney(ns: NS): Promise<{ ok: boolean; detail: string }> {
  if (!isInfiltrationVictoryScreen()) {
    return { ok: false, detail: "not on victory screen" }
  }

  ns.print("Victory reward: sell for money")
  const sold = clickVictoryButton("Sell for")
  if (!sold.ok) {
    return sold
  }

  if (!(await waitForCityNavigationReady(ns))) {
    return { ok: false, detail: "sold for money (UI did not close)" }
  }

  return { ok: true, detail: "sold for money" }
}

function findVictorySelect(): HTMLElement | null {
  const root = findVictoryRoot()
  const select = root?.querySelector(".MuiSelect-select") ?? domDocument().querySelector(".MuiSelect-select")
  return select instanceof HTMLElement ? select : null
}

function findVictoryFactionOption(faction: string): HTMLElement | null {
  for (const option of Array.from(domDocument().querySelectorAll('[role="option"]'))) {
    if (normalizeText(option.textContent ?? "") === faction && option instanceof HTMLElement) {
      return option
    }
  }
  return null
}

/** Text currently shown by the victory faction Select ("" when the control is missing). */
function readVictoryFaction(): string {
  return normalizeText(findVictorySelect()?.textContent ?? "")
}

/** Pick `faction` in the victory Select. Native clicks, so React's current onChange runs. */
async function chooseVictoryFaction(ns: NS, faction: FactionName): Promise<boolean> {
  const select = findVictorySelect()
  if (!select) return false
  if (readVictoryFaction() === faction) return true

  const view = domDocument().defaultView
  select.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, view }))
  select.click()

  // The menu and the Select's own label both commit through React, so wait for the label.
  let optionClicked = false
  for (let menuPoll = 0; menuPoll < FACTION_MENU_POLLS; menuPoll++) {
    if (!optionClicked) {
      const option = findVictoryFactionOption(faction)
      if (option) {
        option.click()
        optionClicked = true
      }
    } else if (readVictoryFaction() === faction) {
      return true
    }
    await ns.sleep(FACTION_MENU_POLL_MS)
  }

  return readVictoryFaction() === faction
}

/** Trade the infiltration reward for reputation with `faction` (DOM only, no fiber access). */
export async function collectInfiltrationVictoryRewardRep(
  ns: NS,
  faction: FactionName
): Promise<{ ok: boolean; detail: string }> {
  if (!isInfiltrationVictoryScreen()) {
    return { ok: false, detail: "not on victory screen" }
  }

  if (!(await chooseVictoryFaction(ns, faction))) {
    return { ok: false, detail: `could not select faction ${faction}` }
  }

  const traded = clickVictoryButton("Trade for")
  if (!traded.ok) {
    return traded
  }

  if (!(await waitForCityNavigationReady(ns))) {
    return { ok: false, detail: `traded rep for ${faction} (UI did not close)` }
  }

  return { ok: true, detail: `traded rep for ${faction}` }
}
