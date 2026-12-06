import { type ReactNode } from "@ns"
import { buildReactTable, getReact } from "@/libraries/scriptLogUi.js"
import { col } from "@/libraries/scriptLogUiLayout.js"
import {
  buildMapGrid,
  exploredCellCount,
  frontierCells,
  geometryForHost,
  globalFrontierRemaining,
  sessionDisplayCoords,
  type LabyrinthState,
  type MapGrid,
  type MapGridChar,
} from "../solvers/labyrinth.js"
import type { LabyrinthMapSnapshot, WorkerSnapshot } from "../types.js"

const WORKER_LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"

const WORKER_COLORS = ["#4fc3f7", "#81c784", "#ffb74d", "#e57373", "#ba68c8", "#4db6ac", "#fff176", "#90a4ae"] as const

const CELL_STYLES: Record<MapGridChar, { bg: string; fg: string; char: string }> = {
  wall: { bg: "#1a1a1a", fg: "#555", char: "#" },
  open: { bg: "#2a2a2a", fg: "#ccc", char: " " },
  unknown: { bg: "#111", fg: "#333", char: "?" },
  worker: { bg: "#1565c0", fg: "#fff", char: "@" },
  frontier: { bg: "#1b3a1b", fg: "#8bc34a", char: "?" },
  claimed: { bg: "#3e2723", fg: "#ffcc80", char: "!" },
  goal: { bg: "#f9a825", fg: "#000", char: "X" },
}

export interface LabyrinthOverviewContext {
  stasisLinked?: readonly string[]
  workers?: readonly WorkerSnapshot[]
}

function workerColor(index: number): string {
  return WORKER_COLORS[index % WORKER_COLORS.length]!
}

function workerLetter(index: number): string {
  return WORKER_LETTERS[index] ?? String(index + 1)
}

function shortenHost(host: string, max = 22): string {
  if (host.length <= max) return host
  return `${host.slice(0, max - 3)}...`
}

function claimForWorker(state: LabyrinthState, workerHost: string): string | null {
  const claims = state.claims ?? {}
  for (const [cell, host] of Object.entries(claims)) {
    if (host === workerHost) return cell
  }
  return null
}

interface WorkerRow {
  letter: string
  color: string
  host: string
  stasis: boolean
  pos: string
  phase: string
  pending: string
  claim: string
  pathDepth: number
  /** idle | busy | offline (not in worker pool) */
  poolState: "idle" | "busy" | "offline"
  /** labyrinth dispatch eligibility */
  availability: "available" | "active" | "unavailable" | "offline"
  availabilityLabel: string
  inSession: boolean
  labAdjacent: boolean
}

function isLabAdjacent(host: string, labHost: string, snap: WorkerSnapshot | undefined): boolean {
  if (!snap) return false
  return snap.host === labHost || snap.neighbors.includes(labHost)
}

function workerAvailability(
  snap: WorkerSnapshot | undefined,
  labHost: string,
  pending: string,
  inSession: boolean
): Pick<WorkerRow, "availability" | "availabilityLabel" | "poolState" | "labAdjacent"> {
  const labAdjacent = isLabAdjacent(snap?.host ?? "", labHost, snap)
  if (!snap) {
    return {
      poolState: "offline",
      labAdjacent: false,
      availability: "offline",
      availabilityLabel: inSession ? "offline (session stale)" : "offline",
    }
  }

  const poolState: WorkerRow["poolState"] = snap.idle ? "idle" : "busy"
  if (!labAdjacent) {
    return {
      poolState,
      labAdjacent: false,
      availability: "unavailable",
      availabilityLabel: snap.idle ? "unavailable (not adjacent)" : "unavailable (busy, not adjacent)",
    }
  }

  if (pending || !snap.idle) {
    const detail = pending ? `active (${pending})` : `active (${snap.lastCommand ?? "busy"})`
    return { poolState, labAdjacent: true, availability: "active", availabilityLabel: detail }
  }

  return {
    poolState,
    labAdjacent: true,
    availability: "available",
    availabilityLabel: "available",
  }
}

function sortedAdjacentHosts(ctx: LabyrinthOverviewContext, labHost: string): string[] {
  return (ctx.workers ?? [])
    .filter((w) => isLabAdjacent(w.host, labHost, w))
    .map((w) => w.host)
    .sort()
}

function buildWorkerRows(state: LabyrinthState, ctx: LabyrinthOverviewContext, labHost: string): WorkerRow[] {
  const workerSnap = new Map((ctx.workers ?? []).map((w) => [w.host, w]))
  const stasis = new Set(ctx.stasisLinked ?? [])
  const adjacentHosts = sortedAdjacentHosts(ctx, labHost)
  const letterByHost = new Map(adjacentHosts.map((host, i) => [host, workerLetter(i)]))
  const colorByHost = new Map(adjacentHosts.map((host, i) => [host, workerColor(i)]))

  return adjacentHosts.map((host, index) => {
    const sess = state.sessions[host]
    const pos = sess ? sessionDisplayCoords(sess) : null
    const snap = workerSnap.get(host)
    const claim = sess ? claimForWorker(state, host) : null
    const pending = state.pending?.[host] ?? ""
    const inSession = sess != null
    const avail = workerAvailability(snap, labHost, pending, inSession)

    return {
      letter: letterByHost.get(host) ?? workerLetter(index),
      color: colorByHost.get(host) ?? workerColor(index),
      host,
      stasis: stasis.has(host),
      pos: pos ? pos.join(",") : "-",
      phase: sess?.phase ?? "-",
      pending: pending || "-",
      claim: claim ?? "-",
      pathDepth: sess?.path.length ?? 0,
      inSession,
      ...avail,
    }
  })
}

function logicalCellAt(grid: MapGrid, gx: number, gy: number): string | null {
  if (gx % 2 !== 0 || gy % 2 !== 0) return null
  const logicalX = grid.minX + (gx / 2) * 2
  const logicalY = grid.minY + (gy / 2) * 2
  return `${logicalX},${logicalY}`
}

const MAP_CELL_PX = 12

/** Shorten a route by half a grid cell at each end so lines stop at cell edges. */
function trimRouteEnds(points: readonly [number, number][], halfCell: number): [number, number][] {
  if (points.length < 2) return [...points]

  const stepToward = (from: [number, number], toward: [number, number], dist: number): [number, number] => {
    const dx = toward[0] - from[0]
    const dy = toward[1] - from[1]
    const len = Math.hypot(dx, dy)
    if (len === 0) return from
    const move = Math.min(dist, len * 0.49)
    return [from[0] + (dx / len) * move, from[1] + (dy / len) * move]
  }

  const out = points.map((p) => [...p] as [number, number])
  out[0] = stepToward(out[0]!, out[1]!, halfCell)
  const last = out.length - 1
  out[last] = stepToward(out[last]!, out[last - 1]!, halfCell)
  return out
}

function gridPointToPx(gx: number, gy: number): string {
  return `${gx * MAP_CELL_PX + MAP_CELL_PX / 2},${gy * MAP_CELL_PX + MAP_CELL_PX / 2}`
}

function renderMapGrid(React: ReturnType<typeof getReact>, grid: MapGrid, workerRows: WorkerRow[]): ReactNode {
  const letterToColor = new Map(workerRows.map((w) => [w.letter, w.color]))
  const mapW = grid.width * MAP_CELL_PX
  const mapH = grid.height * MAP_CELL_PX

  const rows = grid.cells.map((row, gy) =>
    React.createElement(
      "div",
      { key: `r-${gy}`, style: { display: "flex", flexDirection: "row", lineHeight: 1 } },
      row.map((kind, gx) => {
        const displayKind = kind
        let letter: string | undefined
        let bg = CELL_STYLES[displayKind].bg
        let fg = CELL_STYLES[displayKind].fg

        const logicalKey = logicalCellAt(grid, gx, gy)

        if (logicalKey) {
          const w = grid.workerMarkers.get(logicalKey)
          if (w) {
            letter = w === "*" ? "*" : w
            bg = letterToColor.get(w) ?? CELL_STYLES.worker.bg
            fg = "#000"
          } else if (kind === "goal") {
            letter = "X"
            bg = CELL_STYLES.goal.bg
            fg = CELL_STYLES.goal.fg
          }
        }

        const style = CELL_STYLES[displayKind]
        return React.createElement(
          "span",
          {
            key: `c-${gx}-${gy}`,
            style: {
              fontFamily: "monospace",
              fontSize: "11px",
              width: `${MAP_CELL_PX}px`,
              height: `${MAP_CELL_PX}px`,
              lineHeight: `${MAP_CELL_PX}px`,
              display: "inline-block",
              textAlign: "center",
              backgroundColor: bg,
              color: fg,
              border: "1px solid rgba(255,255,255,0.04)",
              boxSizing: "border-box",
            },
            title: logicalKey ?? undefined,
          },
          letter ?? style.char
        )
      })
    )
  )

  const routeLines = grid.routePaths.map((route, index) => {
    const color = letterToColor.get(route.letter) ?? CELL_STYLES.open.fg
    const trimmed = trimRouteEnds(route.points, 0.5)
    const points = trimmed.map(([gx, gy]) => gridPointToPx(gx, gy)).join(" ")
    return React.createElement("polyline", {
      key: `route-${route.letter}-${index}`,
      points,
      fill: "none",
      stroke: color,
      strokeWidth: 2.5,
      strokeLinecap: "butt",
      strokeLinejoin: "round",
      opacity: 0.95,
    })
  })

  return React.createElement(
    "div",
    {
      key: "map",
      style: {
        display: "inline-block",
        border: "1px solid rgba(255,255,255,0.12)",
        padding: 4,
        backgroundColor: "#0d0d0d",
      },
    },
    React.createElement(
      "div",
      {
        style: {
          position: "relative",
          width: `${mapW}px`,
          height: `${mapH}px`,
        },
      },
      [
        React.createElement("div", { key: "cells", style: { position: "relative", zIndex: 1 } }, rows),
        React.createElement(
          "svg",
          {
            key: "routes",
            width: mapW,
            height: mapH,
            style: {
              position: "absolute",
              left: 0,
              top: 0,
              zIndex: 2,
              pointerEvents: "none",
              overflow: "visible",
            },
          },
          routeLines
        ),
      ]
    )
  )
}

const LABYRINTH_EXPLORER_COLUMNS = [
  col("", "center"),
  col("Host", "left"),
  col("Stasis", "center"),
  col("Pos", "right"),
  col("Phase", "left"),
  col("Pending", "left"),
  col("Claim", "left"),
  col("Path", "right"),
  col("Status", "left"),
]

function renderWorkerPanel(rows: WorkerRow[]): ReactNode {
  if (rows.length === 0) {
    const React = getReact()
    return React.createElement(
      "div",
      { style: { fontFamily: "monospace", opacity: 0.7, fontSize: "11px" } },
      "No explorers assigned"
    )
  }

  return buildReactTable({
    widthKey: "dnet/labyrinth/explorers",
    columns: LABYRINTH_EXPLORER_COLUMNS,
    rows: rows.map((row) => [
      row.letter,
      row.host,
      row.stasis ? "yes" : "no",
      row.pos,
      row.phase,
      row.pending,
      row.claim,
      row.inSession ? String(row.pathDepth) : "-",
      row.availabilityLabel,
    ]),
  })
}

function renderStats(
  React: ReturnType<typeof getReact>,
  snapshot: LabyrinthMapSnapshot,
  state: LabyrinthState,
  frontierCount: number
): ReactNode {
  const explored = exploredCellCount(state.map)
  const pendingCount = Object.keys(state.pending ?? {}).length
  const claimCount = Object.keys(state.claims ?? {}).length
  const explorers = Object.keys(state.sessions).length
  const frontierOpen = globalFrontierRemaining(state.map)

  const parts = [
    snapshot.hostname,
    `status ${snapshot.status}`,
    `explored ${explored}`,
    `frontier ${frontierCount}${frontierOpen ? "" : " (done)"}`,
    `claims ${claimCount}`,
    `pending ${pendingCount}`,
    `explorers ${explorers}`,
    state.goal != null ? `goal ${state.goal.join(",")}` : "goal ?",
  ]
  if (snapshot.lastError) parts.push(snapshot.lastError)

  return React.createElement(
    "div",
    {
      style: {
        fontFamily: "monospace",
        fontSize: "11px",
        marginBottom: 6,
        lineHeight: 1.4,
      },
    },
    parts.join("  |  ")
  )
}

function availabilitySummary(rows: WorkerRow[]): string {
  let available = 0
  let active = 0
  let unavailable = 0
  let offline = 0
  for (const row of rows) {
    if (row.availability === "available") available++
    else if (row.availability === "active") active++
    else if (row.availability === "unavailable") unavailable++
    else offline++
  }
  return `available ${available}  active ${active}  unavailable ${unavailable}  offline ${offline}`
}

function renderLegend(React: ReturnType<typeof getReact>, workerRows: WorkerRow[]): ReactNode {
  const mapSymbols = [
    "# wall",
    "space corridor",
    "? unknown / open frontier",
    "! claim target (no letter)",
    "X end of the labyrinth",
    "A-Z explorer at current position",
    "colored line route to claim",
  ]

  const mapWorkers = workerRows.filter((r) => r.pos !== "-")
  const poolRows = workerRows.filter((r) => r.pos === "-")

  const sessionLegend =
    mapWorkers.length === 0
      ? React.createElement("div", { key: "no-session", style: { opacity: 0.7 } }, "No explorers in maze yet")
      : React.createElement(
          "div",
          { key: "session-legend" },
          mapWorkers.map((row) =>
            React.createElement(
              "div",
              {
                key: row.host,
                style: {
                  display: "flex",
                  flexDirection: "row",
                  gap: 8,
                  alignItems: "center",
                  marginBottom: 3,
                },
              },
              [
                React.createElement(
                  "span",
                  {
                    key: "badge",
                    style: {
                      backgroundColor: row.color,
                      color: "#000",
                      fontWeight: "bold",
                      width: 18,
                      textAlign: "center",
                      borderRadius: 2,
                    },
                  },
                  row.letter
                ),
                React.createElement(
                  "span",
                  { key: "host", style: { minWidth: 140 }, title: row.host },
                  shortenHost(row.host, 24)
                ),
                React.createElement(
                  "span",
                  { key: "stasis", style: { width: 52, opacity: 0.85 } },
                  row.stasis ? "stasis" : ""
                ),
                React.createElement("span", { key: "status" }, row.availabilityLabel),
              ]
            )
          )
        )

  const poolLegend =
    poolRows.length === 0
      ? null
      : React.createElement("div", { key: "pool-legend", style: { marginTop: 6 } }, [
          React.createElement(
            "div",
            { key: "pool-hdr", style: { opacity: 0.75, marginBottom: 3 } },
            "Adjacent pool workers (no position yet):"
          ),
          ...poolRows.map((row) =>
            React.createElement(
              "div",
              { key: row.host, style: { display: "flex", flexDirection: "row", gap: 8, marginBottom: 2 } },
              [
                React.createElement(
                  "span",
                  {
                    key: "badge",
                    style: {
                      backgroundColor: row.color,
                      color: "#000",
                      fontWeight: "bold",
                      width: 18,
                      textAlign: "center",
                      borderRadius: 2,
                    },
                  },
                  row.letter
                ),
                React.createElement(
                  "span",
                  { key: "host", style: { minWidth: 140 }, title: row.host },
                  shortenHost(row.host, 24)
                ),
                React.createElement(
                  "span",
                  { key: "stasis", style: { width: 52, opacity: 0.85 } },
                  row.stasis ? "stasis" : ""
                ),
                React.createElement("span", { key: "status" }, row.availabilityLabel),
              ]
            )
          ),
        ])

  return React.createElement(
    "div",
    {
      style: {
        fontFamily: "monospace",
        fontSize: "10px",
        marginTop: 8,
        padding: 6,
        border: "1px solid rgba(255,255,255,0.1)",
        backgroundColor: "rgba(255,255,255,0.02)",
      },
    },
    [
      React.createElement("div", { key: "hdr", style: { fontWeight: "bold", marginBottom: 4 } }, "Legend"),
      React.createElement(
        "div",
        { key: "symbols", style: { opacity: 0.85, marginBottom: 6 } },
        mapSymbols.join("  |  ")
      ),
      React.createElement(
        "div",
        { key: "summary", style: { marginBottom: 6, opacity: 0.9 } },
        availabilitySummary(workerRows)
      ),
      React.createElement("div", { key: "workers-hdr", style: { opacity: 0.75, marginBottom: 3 } }, "Map workers:"),
      sessionLegend,
      poolLegend,
    ].filter(Boolean)
  )
}

/** Full maze extents when the layout size is known (name-based geometry, not switched off). */
function roomBoundsFor(
  state: LabyrinthState,
  hostname: string
): { minX: number; maxX: number; minY: number; maxY: number } | undefined {
  if (state.geometryOff === true) return undefined
  const geometry = geometryForHost(state.host ?? hostname)
  return geometry ? { minX: 1, maxX: geometry.maxX, minY: 1, maxY: geometry.maxY } : undefined
}

/** One labyrinth: stats line, map, explorer table and legend. Also drawn by the bench page (bench/dnet). */
export function buildLabyrinthMapReact(snapshot: LabyrinthMapSnapshot, ctx: LabyrinthOverviewContext): ReactNode {
  const React = getReact()
  const state = snapshot.state as LabyrinthState | null
  if (!state || state.type !== "labyrinth") {
    return React.createElement("div", { style: { fontFamily: "monospace" } }, `${snapshot.hostname}: no map`)
  }

  const frontier = frontierCells(state.map)
  const workerRows = buildWorkerRows(state, ctx, snapshot.hostname)
  const workerHostOrder = workerRows.map((r) => r.host)
  const grid = buildMapGrid(state.map, state.sessions, {
    frontier,
    claims: state.claims ?? {},
    workerHostOrder,
    goal: state.goal ?? null,
    roomBounds: roomBoundsFor(state, snapshot.hostname),
  })

  if (!grid) {
    return React.createElement("div", { style: { fontFamily: "monospace", fontSize: "11px", marginBottom: 8 } }, [
      renderStats(React, snapshot, state, frontier.length),
      React.createElement("div", { key: "empty" }, "No cells mapped yet -- waiting for labreport"),
      renderWorkerPanel(workerRows),
      renderLegend(React, workerRows),
    ])
  }

  return React.createElement("div", { style: { fontFamily: "monospace", marginBottom: 12 } }, [
    renderStats(React, snapshot, state, frontier.length),
    React.createElement(
      "div",
      {
        key: "body",
        style: { display: "flex", flexDirection: "row", gap: 12, alignItems: "flex-start", flexWrap: "wrap" },
      },
      [renderMapGrid(React, grid, workerRows), renderWorkerPanel(workerRows)]
    ),
    renderLegend(React, workerRows),
  ])
}

export function renderLabyrinthOverview(
  tab: { react(node: ReactNode, size?: { widthPx?: number; heightPx?: number }): void },
  labyrinths: readonly LabyrinthMapSnapshot[],
  ctx: LabyrinthOverviewContext = {}
): void {
  if (labyrinths.length === 0) return
  const sorted = [...labyrinths].sort((a, b) => a.hostname.localeCompare(b.hostname))
  for (const snap of sorted) {
    const state = snap.state as LabyrinthState | null
    const frontierList = state?.type === "labyrinth" ? frontierCells(state.map) : []
    const workerRows = state?.type === "labyrinth" ? buildWorkerRows(state, ctx, snap.hostname) : []
    const workerHostOrder = workerRows.map((r) => r.host)
    const grid =
      state?.type === "labyrinth"
        ? buildMapGrid(state.map, state.sessions, {
            frontier: frontierList,
            claims: state.claims ?? {},
            workerHostOrder,
            goal: state.goal ?? null,
            roomBounds: roomBoundsFor(state, snap.hostname),
          })
        : null
    const mapH = grid ? grid.height * 14 + 16 : 0
    const mapW = grid ? grid.width * 13 + 16 : 0
    const heightPx = Math.max(200, mapH + 160 + workerRows.length * 14)
    const widthPx = Math.max(680, mapW + 460)
    tab.react(buildLabyrinthMapReact(snap, ctx), { widthPx, heightPx })
  }
}
