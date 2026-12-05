import { type ReactNode } from "@ns"
import { DEFAULT_LAYOUT, getReact } from "@/libraries/scriptLogUi.js"
import type { SimBand } from "./simTypes.js"

/**
 * The Chart tab: a backdrop of what 100 simulated runs did, with the live session drawn on top.
 *
 * Net worth on a log axis, because compounding makes equal vertical distance an equal multiple.
 * Everything is an SVG so it renders inside the tail window like the IPvGO board does, instead of
 * touching the page DOM.
 */
export interface StockChartSnapshot {
  /** Net worth after each update of this session, oldest first. */
  netWorth: number[]
  /** Latest completed backdrop, or null while the first one computes. */
  band: SimBand | null
  /** Worker state, for the caption under the chart. */
  status: string
}

export const CHART_WIDTH_PX = 624
export const CHART_HEIGHT_PX = 260

/**
 * Taken from the tail layout rather than hardcoded: the chart must never look like fine print next
 * to the tables, and 9px labels were exactly that.
 */
const FONT_PX = DEFAULT_LAYOUT.fontSizePx
const PAD_LEFT = 66
const PAD_RIGHT = 10
const PAD_TOP = 24
const PAD_BOTTOM = 24
const BAND_FILL = "rgba(76, 157, 240, 0.18)"
const BAND_EDGE = "rgba(76, 157, 240, 0.5)"
const MEDIAN_STROKE = "#4c9df0"
const SESSION_STROKE = "#3ddc84"
const AXIS = "rgba(255, 255, 255, 0.22)"
const TEXT = "rgba(255, 255, 255, 0.62)"

function money(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "-"
  const units = ["", "k", "m", "b", "t", "q", "Q", "S", "s"]
  let scaled = value
  let unit = 0
  while (scaled >= 1000 && unit < units.length - 1) {
    scaled /= 1000
    unit++
  }
  const digits = scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2
  return `$${scaled.toFixed(digits)}${units[unit]}`
}

/** Log-scaled y across the whole picture, so the band and the line share one frame. */
function scaleY(value: number, logMin: number, logMax: number): number {
  const plot = CHART_HEIGHT_PX - PAD_TOP - PAD_BOTTOM
  const v = Math.max(1e-9, value)
  const ratio = (Math.log10(v) - logMin) / Math.max(1e-9, logMax - logMin)
  return PAD_TOP + plot - ratio * plot
}

function scaleX(tick: number, ticks: number): number {
  const plot = CHART_WIDTH_PX - PAD_LEFT - PAD_RIGHT
  return PAD_LEFT + (ticks <= 0 ? 0 : (tick / ticks) * plot)
}

export function buildStockChartNode(snapshot: StockChartSnapshot): ReactNode {
  const React = getReact()
  const band = snapshot.band
  const session = snapshot.netWorth
  // The horizon is whichever reaches further: the backdrop, or the live session outgrowing it
  // while the next simulation is still running.
  const ticks = Math.max(band?.ticks ?? 0, session.length - 1, 1)

  const values: number[] = [...session]
  if (band) values.push(...band.p10, ...band.p50, ...band.p90)
  const positive = values.filter((v) => Number.isFinite(v) && v > 0)
  const low = positive.length > 0 ? Math.min(...positive) : 1
  const high = positive.length > 0 ? Math.max(...positive) : 10
  const logMin = Math.floor(Math.log10(low))
  const logMax = Math.ceil(Math.log10(Math.max(high, low * 10)))

  const children: ReactNode[] = []

  // Gridlines: one per decade, labelled with the money at that height.
  for (let exponent = logMin; exponent <= logMax; exponent++) {
    const y = scaleY(Math.pow(10, exponent), logMin, logMax)
    children.push(
      React.createElement("line", {
        key: `grid-${exponent}`,
        x1: PAD_LEFT,
        y1: y,
        x2: CHART_WIDTH_PX - PAD_RIGHT,
        y2: y,
        stroke: AXIS,
        strokeWidth: 1,
      }),
      React.createElement(
        "text",
        { key: `grid-label-${exponent}`, x: PAD_LEFT - 8, y: y + 4, fill: TEXT, fontSize: FONT_PX, textAnchor: "end" },
        money(Math.pow(10, exponent)),
      ),
    )
  }

  if (band) {
    const upper = band.at.map((tick, i) => `${scaleX(tick, ticks)},${scaleY(band.p90[i], logMin, logMax)}`)
    const lower = band.at
      .map((tick, i) => `${scaleX(tick, ticks)},${scaleY(band.p10[i], logMin, logMax)}`)
      .reverse()
    children.push(
      React.createElement("polygon", {
        key: "band",
        points: [...upper, ...lower].join(" "),
        fill: BAND_FILL,
        stroke: BAND_EDGE,
        strokeWidth: 1,
      }),
      React.createElement("polyline", {
        key: "median",
        points: band.at.map((tick, i) => `${scaleX(tick, ticks)},${scaleY(band.p50[i], logMin, logMax)}`).join(" "),
        fill: "none",
        stroke: MEDIAN_STROKE,
        strokeWidth: 2,
      }),
    )
  }

  if (session.length > 1) {
    const points = session
      .map((value, tick) => `${scaleX(tick, ticks)},${scaleY(value, logMin, logMax)}`)
      .join(" ")
    children.push(
      React.createElement("polyline", {
        key: "session",
        points,
        fill: "none",
        stroke: SESSION_STROKE,
        strokeWidth: 2.5,
      }),
    )
  }

  // x axis: game time, since one update is 6 seconds.
  for (let step = 0; step <= 4; step++) {
    const tick = Math.round((ticks * step) / 4)
    children.push(
      React.createElement(
        "text",
        {
          key: `x-${step}`,
          x: scaleX(tick, ticks),
          y: CHART_HEIGHT_PX - 6,
          fill: TEXT,
          fontSize: FONT_PX,
          textAnchor: step === 0 ? "start" : step === 4 ? "end" : "middle",
        },
        `${((tick * 6) / 3600).toFixed(1)}h`,
      ),
    )
  }

  children.push(
    React.createElement(
      "text",
      { key: "legend-session", x: PAD_LEFT, y: PAD_TOP - 9, fill: SESSION_STROKE, fontSize: FONT_PX },
      `session ${snapshot.netWorth.length === 0 ? "-" : money(snapshot.netWorth[snapshot.netWorth.length - 1])}`,
    ),
    React.createElement(
      "text",
      { key: "legend-band", x: PAD_LEFT + 150, y: PAD_TOP - 9, fill: MEDIAN_STROKE, fontSize: FONT_PX },
      band
        ? `sim p10-p90, median ${money(band.p50[band.p50.length - 1])}, ${(band.winRate * 100).toFixed(0)}% up`
        : "sim running...",
    ),
  )

  return React.createElement(
    "svg",
    {
      key: "stock-chart",
      width: CHART_WIDTH_PX,
      height: CHART_HEIGHT_PX,
      viewBox: `0 0 ${CHART_WIDTH_PX} ${CHART_HEIGHT_PX}`,
      style: { display: "block" },
    },
    ...children,
  )
}
