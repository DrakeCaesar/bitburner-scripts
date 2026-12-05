import { NS } from "@ns"
import { createAugmentsWindow, updateAugmentsView } from "./libraries/dashboard/augments.js"
import { createNodesWindow, updateNodesView } from "./libraries/dashboard/nodes.js"
import { createServerListWindow, updateServerList } from "./libraries/dashboard/serverList.js"
import { createSidebarHooks } from "./libraries/dashboard/sidebarHooks.js"
import { formatNumber } from "./libraries/format.js"
import { domDocument } from "./libraries/domAccess.js"

/** How often the floating windows are rebuilt: `ns.ps`, the stock book and the augment list are not free. */
const WINDOW_REFRESH_MS = 1000
/**
 * How often the Overview rows are re-read. The panel repairs itself on React's re-render and on a
 * tab switch through its own observer and listeners (sidebarHooks.ts); this tick only refreshes the
 * values, so it can be slow.
 */
const SIDEBAR_TICK_MS = 500

/**
 * Unified Dashboard Script
 * Combines server list, purchased nodes, and augments views into one script
 * Reduces RAM usage by only accessing document/window once
 */
export async function main(ns: NS): Promise<void> {
  const scriptName = ns.getScriptName()
  const hostname = ns.getHostname()
  const processes = ns.ps(hostname)

  // Kill any other instances of this script
  for (const proc of processes) {
    if (proc.filename === scriptName && proc.pid !== ns.pid) {
      ns.kill(proc.pid)
    }
  }

  // Check for existing windows and preserve their positions
  const existingServerList = domDocument().querySelector("#server-list-window") as HTMLElement
  const existingNodes = domDocument().querySelector("#nodes-window") as HTMLElement
  const existingTargets = domDocument().querySelector("#target-analysis-window") as HTMLElement
  const existingAugments = domDocument().querySelector("#augments-window") as HTMLElement

  // Extract positions and collapsed state from existing windows
  const getPosition = (element: HTMLElement | null): { x: number; y: number } | null => {
    if (!element) return null
    const style = getComputedStyle(element)
    const matrix = new DOMMatrix(style.transform)
    return { x: matrix.m41 || 0, y: matrix.m42 || 0 }
  }

  const getCollapsedState = (element: HTMLElement | null): boolean => {
    if (!element) return false
    // Check if the content area has the collapsed class (without MuiCollapse-entered)
    const contentArea = element.querySelector('[class*="MuiCollapse-root"]')
    if (!contentArea) return false
    return !contentArea.classList.contains("MuiCollapse-entered")
  }

  const serverListPos = getPosition(existingServerList)
  const nodesPos = getPosition(existingNodes)
  const augmentsPos = getPosition(existingAugments)

  const serverListCollapsed = getCollapsedState(existingServerList)
  const nodesCollapsed = getCollapsedState(existingNodes)
  const augmentsCollapsed = getCollapsedState(existingAugments)

  // Remove existing windows
  if (existingServerList) existingServerList.remove()
  if (existingNodes) existingNodes.remove()
  if (existingTargets) existingTargets.remove()
  if (existingAugments) existingAugments.remove()

  // Extract primary text color from game's CSS (do this once)
  const primaryElement = domDocument().querySelector('[class*="css-"][class*="-primary"]') as HTMLElement
  let primaryColor = "#0f0" // Fallback green
  if (primaryElement) {
    const computedStyle = getComputedStyle(primaryElement)
    primaryColor = computedStyle.color || primaryColor
  }

  // Create all windows with preserved positions and collapsed states
  const serverListWindow = createServerListWindow(ns, primaryColor, serverListPos ?? undefined, serverListCollapsed)
  const nodesWindow = createNodesWindow(ns, primaryColor, nodesPos ?? undefined, nodesCollapsed)
  // const targetsWindow = createTargetsWindow(ns, primaryColor)
  const augmentsWindow = createAugmentsWindow(ns, primaryColor, augmentsPos ?? undefined, augmentsCollapsed)

  // The Overview panel re-renders every 600 ms and is rebuilt when it is collapsed and reopened, so
  // its placeholders are written on a fast tick of their own rather than once a second with the
  // windows below (see sidebarHooks.ts). The values are cheap; the windows are not.
  const sidebar = createSidebarHooks(ns, () => ({
    headers: ["Kar", "Exp", "Mon"],
    values: [
      formatNumber(ns.heart.break()),
      formatNumber(ns.getTotalScriptExpGain()),
      formatNumber(ns.getTotalScriptIncome()[0]),
    ],
  }))

  let nextWindowRefresh = 0
  ns.atExit(() => sidebar.dispose())
  while (true) {
    const now = Date.now()
    if (now >= nextWindowRefresh) {
      try {
        // Put the windows back if the game re-rendered the panel they hang off.
        serverListWindow.floatWindow.ensureAttached()
        nodesWindow.floatWindow.ensureAttached()
        augmentsWindow.floatWindow.ensureAttached()

        updateServerList(ns, serverListWindow.container, primaryColor)
        updateNodesView(ns, nodesWindow.container, primaryColor)
        // updateTargetsView(ns, targetsWindow.container, primaryColor)
        updateAugmentsView(ns, augmentsWindow.container, primaryColor)
      } catch (err) {
        ns.print("ERROR: Update Skipped: " + String(err))
      }
      nextWindowRefresh = now + WINDOW_REFRESH_MS
    }

    sidebar.pump()
    await ns.sleep(SIDEBAR_TICK_MS)
  }
}
