import { NS } from "@ns"
import { runCoordinator } from "./dnet/engine/coordinator.js"
import { createDashboard, renderDashboard } from "./dnet/ui/dashboard.js"
import { openTailLog, renderTabbedTailLog } from "@/libraries/scriptLogUiLayout.js"
import { killOtherInstances } from "./libraries/batchCalculations.js"

export async function main(ns: NS): Promise<void> {
  ns.disableLog("ALL")
  ns.clearLog()
  // Every other long-running entry script does this: two coordinators double the ns.sleep timer
  // load, the registry syncs and the tail renders, which is what shows up as a laggy game.
  await killOtherInstances(ns)
  openTailLog(ns, "dnet")

  const dashboard = createDashboard()
  let lastRender = 0

  const showError = async (message: string): Promise<void> => {
    dashboard.log.clearPanels()
    dashboard.log.tab("overview").text(message.startsWith("ERROR:") ? message : `ERROR: ${message}`)
    await renderTabbedTailLog(ns, dashboard.log)
  }

  try {
    await runCoordinator(ns, {
      mazeFirstWhenLinked: ns.args.includes("--pinned-maze"),
      onProgress: async (snap) => {
        const now = Date.now()
        const tabRefresh = dashboard.log.hasPendingLayoutRefresh()
        if (!tabRefresh && now - lastRender < 400) return
        lastRender = now
        await renderDashboard(ns, dashboard, snap)
      },
      onError: showError,
    })
  } catch (err) {
    await showError(err instanceof Error ? err.message : String(err))
  }
}

export function autocomplete(_data: unknown, args: unknown[]): string[] {
  return args.includes("--pinned-maze") ? [] : ["--pinned-maze"]
}
