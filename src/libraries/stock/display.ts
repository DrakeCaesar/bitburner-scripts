import { NS } from "@ns"
import {
  col,
  renderTabbedTailLog,
  TabbedScriptLogBuilder,
  W,
  type TabDefinition,
} from "@/libraries/scriptLogUiLayout.js"
import { buildStockChartNode, CHART_HEIGHT_PX, CHART_WIDTH_PX } from "@/libraries/stock/chart.js"
import { formatSnapshotMoney } from "@/libraries/stock/trader.js"
import type { StockSymbolSnapshot, StockTraderSnapshot } from "@/libraries/stock/types.js"

export const STOCK_TABS: TabDefinition[] = [
  { id: "chart", label: "Chart" },
  { id: "overview", label: "Overview" },
  { id: "positions", label: "Positions" },
  { id: "log", label: "Log" },
]

function pct(value: number): string {
  return Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : "-"
}

function edgePct(value: number): string {
  if (!Number.isFinite(value)) return "-"
  const sign = value >= 0 ? "+" : "-"
  return `${sign}${(Math.abs(value) * 100).toFixed(3)}%`
}

function formatPosition(snap: StockSymbolSnapshot): string {
  const parts: string[] = []
  if (snap.longShares > 0) parts.push(`L ${snap.longShares}`)
  if (snap.shortShares > 0) parts.push(`S ${snap.shortShares}`)
  return parts.length > 0 ? parts.join(" ") : "-"
}

function populateOverviewTab(ns: NS, tabbedLog: TabbedScriptLogBuilder, snapshot: StockTraderSnapshot): void {
  const builder = tabbedLog.tab("overview")
  builder.keyValueTable({
    title: "WSE portfolio",
    rows: [
      { label: "Home cash", value: formatSnapshotMoney(ns, snapshot.homeCash) },
      { label: "Cash reserve", value: formatSnapshotMoney(ns, snapshot.moneyKeep) },
      { label: "Investable", value: formatSnapshotMoney(ns, snapshot.investableCash) },
      { label: "Positions value", value: formatSnapshotMoney(ns, snapshot.portfolioValue) },
      { label: "Net worth", value: formatSnapshotMoney(ns, snapshot.totalNetWorth) },
      { label: "Session P/L", value: formatSnapshotMoney(ns, snapshot.sessionProfit) },
      { label: "Ticks", value: String(snapshot.tickCount) },
      { label: "Commission", value: formatSnapshotMoney(ns, snapshot.commission) },
      { label: "Strategy", value: snapshot.configSummary },
    ],
    separatorAfter: [4],
  })

  builder.text("Session P/L: net worth vs first tick (home cash + marked positions).")
}

function populatePositionsTab(ns: NS, tabbedLog: TabbedScriptLogBuilder, snapshot: StockTraderSnapshot): void {
  const builder = tabbedLog.tab("positions")
  const highlightCells = new Set<string>()

  const rows = snapshot.symbols.map((snap, rowIdx) => {
    const hasPosition = snap.longShares > 0 || snap.shortShares > 0
    const actionable = snap.signal !== "wait"
    if (hasPosition || actionable) {
      for (let col = 0; col < 8; col++) highlightCells.add(`${rowIdx},${col}`)
    }

    const unrealized = snap.longUnrealized + snap.shortUnrealized
    return [
      snap.symbol,
      formatSnapshotMoney(ns, snap.price),
      pct(snap.forecast),
      pct(snap.volatility),
      edgePct(snap.edge),
      formatPosition(snap),
      snap.signal,
      formatSnapshotMoney(ns, unrealized),
    ]
  })

  builder.table({
    title: "Symbols (4S)",
    columns: [
      col("Sym", "left", W.sym),
      col("Price", "right", W.money),
      col("Fcst", "right", W.rep),
      col("Vol", "right", W.rep),
      col(snapshot.symbols.some((s) => s.edgeFromPrices) ? "Edge est" : "Edge", "right", W.rep),
      col("Pos", "left", W.rate),
      col("Signal", "left", W.signal),
      col("Unreal P/L", "right", W.pl),
    ],
    rows,
    highlightCells,
  })
}

function populateLogTab(tabbedLog: TabbedScriptLogBuilder, snapshot: StockTraderSnapshot): void {
  const builder = tabbedLog.tab("log")
  if (snapshot.lastTickActions.length > 0) {
    builder.text(snapshot.lastTickActions.join("\n"))
  } else {
    builder.text("(no actions yet)")
  }
}

function populateChartTab(tabbedLog: TabbedScriptLogBuilder, snapshot: StockTraderSnapshot): void {
  const builder = tabbedLog.tab("chart")
  const chart = snapshot.chart
  if (!chart) {
    builder.text("Chart unavailable.")
    return
  }
  builder.react(buildStockChartNode(chart), { widthPx: CHART_WIDTH_PX, heightPx: CHART_HEIGHT_PX })
  const band = chart.band
  builder.text(
    band
      ? `Backdrop: ${band.seeds} simulated runs x ${band.ticks} updates, ${(band.winRate * 100).toFixed(0)}% finished up. ` +
          `Live: ${chart.netWorth.length} update${chart.netWorth.length === 1 ? "" : "s"} so far. ${chart.status}`
      : `Backdrop simulation: ${chart.status}`
  )
}

export async function renderStockTraderDashboard(
  ns: NS,
  tabbedLog: TabbedScriptLogBuilder,
  snapshot: StockTraderSnapshot
): Promise<void> {
  tabbedLog.clearPanels()
  populateChartTab(tabbedLog, snapshot)
  populateOverviewTab(ns, tabbedLog, snapshot)
  populatePositionsTab(ns, tabbedLog, snapshot)
  populateLogTab(tabbedLog, snapshot)
  await renderTabbedTailLog(ns, tabbedLog)
}
