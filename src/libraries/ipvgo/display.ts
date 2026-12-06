import { NS, type ReactNode } from "@ns"
import type { GoOpponent } from "@ns"
import { col, mergeTailLayout, ScriptLogBuilder, type AdaptiveTailLogHandle } from "@/libraries/scriptLogUiLayout.js"
import {
  buildReactTable,
  cellStyle,
  computeReactTableWidthPx,
  estimateReactTableHeightPx,
  getReact,
  headerCellStyle,
  type ReactTableConfig,
} from "@/libraries/scriptLogUi.js"
import { boardGridSizePx, buildBoardCell, buildCoordCell, buildEmptyCell, type CellHighlight } from "./boardSvgs.js"
import { columnLabel, formatIpvgoPoint, parseIpvgoPoint, rowLabel } from "./coords.js"
import type { IpvgoBoard, IpvgoBoardSize, IpvgoMove, IpvgoValidMoves } from "./types.js"
import { IPVGO_BOARD_SIZES, IPVGO_BONUS_LABEL, IPVGO_HIDDEN_OPPONENT, IPVGO_OPPONENTS } from "./types.js"
import {
  getFactionSims,
  isFactionEnabled,
  estimateFactionGains,
  estimateNodePowerByFaction,
  pickHighestGainFaction,
  type IpvgoFactionConfig,
  type IpvgoFactionGain,
} from "./factionConfig.js"
import {
  getDeferredSetup,
  queueFactionEnabledToggle,
  queueSetupBoardClick,
  setupCellKey,
  type IpvgoSetupSelection,
} from "./uiControl.js"

export type IpvgoGameMoveRow = {
  number: number
  /** Opponent (White). */
  white: string
  whiteMs?: number
  /** Us (Black). */
  black: string
  blackMs?: number
  /** Nodes the search spent on this move. */
  blackSims?: number
  /** Search value (probability of winning) the move was chosen with. */
  value?: number
  /** Search depth the node budget reached for this move. */
  depth?: number
  /** Result row marker. */
  result?: boolean
}

export type IpvgoFactionStats = {
  wins: number
  losses: number
  winStreak: number
  bonusPercent: number
  bonusDescription: string
}

export type IpvgoDashboardSnapshot = {
  opponent: GoOpponent
  boardSize: number
  iterations: number
  gamesPlayed: number
  moveNumber: number
  currentPlayer: string
  komi: number
  blackScore: number
  whiteScore: number
  board: IpvgoBoard
  validMoves?: IpvgoValidMoves
  legalCount: number
  thinking: boolean
  thinkMs: number
  sims: number
  lastOurMove?: IpvgoMove
  lastOpponentMove?: string
  phase: string
  winStreak: number
  wins: number
  losses: number
  /** Cached from ns.go.analysis.getStats(); UI must not call Netscript during render. */
  opponentStats: Partial<Record<GoOpponent, IpvgoFactionStats>>
  gameMoves: readonly IpvgoGameMoveRow[]
  /** Queued opponent/size after the current game finishes. */
  deferredSetup?: IpvgoSetupSelection | null
  /** Per-faction search iteration count (from ipvgo-settings.json). */
  factionSims: Partial<Record<GoOpponent, number>>
  /** Per-faction auto-rotation enable (from ipvgo-settings.json). */
  factionEnabled: Partial<Record<GoOpponent, boolean>>
  /** Estimated node power used to pick the auto opponent. */
  nodePowerByFaction: Partial<Record<GoOpponent, number>>
  /** Expected node power per win against each faction; drives the auto-rotation. */
  factionGains: Partial<Record<GoOpponent, IpvgoFactionGain>>
  /** Faction with the largest expected gain (auto target for next game). */
  autoOpponent: GoOpponent
  /** When set, the run always returns to this faction instead of auto-rotating. */
  lockedOpponent?: GoOpponent
}

export function createIpvgoSnapshot(
  opponent: GoOpponent,
  boardSize: number,
  iterations: number
): IpvgoDashboardSnapshot {
  return {
    opponent,
    boardSize,
    iterations,
    gamesPlayed: 0,
    moveNumber: 0,
    currentPlayer: "None",
    komi: 5.5,
    blackScore: 0,
    whiteScore: 0,
    board: [],
    legalCount: 0,
    thinking: false,
    thinkMs: 0,
    sims: 0,
    phase: "Starting",
    winStreak: 0,
    wins: 0,
    losses: 0,
    opponentStats: {},
    gameMoves: [],
    factionSims: {},
    factionEnabled: {},
    nodePowerByFaction: {},
    factionGains: {},
    autoOpponent: opponent,
  }
}

const MAX_MOVE_ROWS = 60

function formatMove(move: IpvgoMove): string {
  return move.type === "pass" ? "pass" : formatIpvgoPoint(move.x, move.y)
}

function upsertGameMoveRow(
  gameMoves: readonly IpvgoGameMoveRow[],
  number: number,
  patch: Partial<Omit<IpvgoGameMoveRow, "number">>
): IpvgoGameMoveRow[] {
  const rows = [...gameMoves]
  const idx = rows.findIndex((row) => row.number === number)
  if (idx >= 0) {
    rows[idx] = { ...rows[idx], ...patch }
    return rows
  }
  return [...rows, { number, white: "", black: "", ...patch }]
}

function formatOppTime(row: IpvgoGameMoveRow): string {
  if (row.whiteMs == null) return "-"
  return `${row.whiteMs.toFixed(0)}`
}

export function recordOurMove(
  snapshot: IpvgoDashboardSnapshot,
  moveNumber: number,
  move: IpvgoMove,
  timing?: { thinkMs?: number; sims?: number; value?: number; depth?: number }
): IpvgoDashboardSnapshot {
  return {
    ...snapshot,
    gameMoves: upsertGameMoveRow(snapshot.gameMoves, moveNumber, {
      black: formatMove(move),
      blackMs: timing?.thinkMs,
      blackSims: timing?.sims,
      value: timing?.value,
      depth: timing?.depth,
    }),
  }
}

export function recordOurCheat(
  snapshot: IpvgoDashboardSnapshot,
  moveNumber: number,
  label: string,
  timing?: { elapsedMs?: number; sims?: number; value?: number; depth?: number }
): IpvgoDashboardSnapshot {
  return {
    ...snapshot,
    gameMoves: upsertGameMoveRow(snapshot.gameMoves, moveNumber, {
      black: label,
      blackMs: timing?.elapsedMs,
      blackSims: timing?.sims,
      value: timing?.value,
      depth: timing?.depth,
    }),
  }
}

export function recordOpponentMove(
  snapshot: IpvgoDashboardSnapshot,
  moveNumber: number,
  move: string,
  thinkMs?: number
): IpvgoDashboardSnapshot {
  return {
    ...snapshot,
    gameMoves: upsertGameMoveRow(snapshot.gameMoves, moveNumber, { white: move, whiteMs: thinkMs }),
  }
}

export function recordGameResult(
  snapshot: IpvgoDashboardSnapshot,
  won: boolean,
  blackScore: number,
  whiteScore: number
): IpvgoDashboardSnapshot {
  const rows = [...snapshot.gameMoves]
  rows.push({
    number: rows.length + 1,
    // The outcome and the final score share our column: the opponent column is narrow and
    // one long string there would run into its neighbours.
    black: `${won ? "WIN" : "LOSS"} ${blackScore.toFixed(1)}:${whiteScore.toFixed(1)}`,
    white: "",
    result: true,
  })
  return { ...snapshot, gameMoves: rows }
}

function formatStreak(winStreak: number): string {
  if (winStreak === 0) return "-"
  if (winStreak > 0) return `${winStreak}W`
  return `${Math.abs(winStreak)}L`
}

function scoreLeadText(blackScore: number, whiteScore: number): string {
  const lead = blackScore - whiteScore
  if (lead === 0) return "even"
  return lead > 0 ? `B+${lead.toFixed(1)}` : `W+${(-lead).toFixed(1)}`
}

function factionRecordLabel(
  opponent: GoOpponent,
  snapshot: IpvgoDashboardSnapshot,
  options?: { auto?: boolean }
): string {
  const stats = snapshot.opponentStats[opponent]
  const autoMark = options?.auto ? " A" : ""
  if (!stats) return `${opponent}${autoMark}`
  return `${opponent} (${stats.wins}-${stats.losses})${autoMark}`
}

function formatNodePower(snapshot: IpvgoDashboardSnapshot, faction: GoOpponent): string {
  const np = snapshot.nodePowerByFaction[faction]
  if (np == null) return "-"
  return np >= 1000 ? `${(np / 1000).toFixed(1)}k` : String(Math.round(np))
}

/**
 * The node-power multiplier a win against this faction pays: the board's difficulty
 * multiplier, the win-streak multiplier the win would land on, and the share of past games
 * we won. That product is what makes 5x5 Illuminati (8x) worth farming over a 13x13 board.
 */
function factionPayLabel(snapshot: IpvgoDashboardSnapshot, faction: GoOpponent): string {
  const gain = snapshot.factionGains[faction]
  if (!gain) return "-"
  const pay = gain.difficulty * gain.streak * gain.winProbability
  return pay >= 100 ? Math.round(pay).toString() : pay.toFixed(1)
}

function factionRewardLabel(opponent: GoOpponent, snapshot: IpvgoDashboardSnapshot): string {
  const stats = snapshot.opponentStats[opponent]
  const reward = stats?.bonusDescription || IPVGO_BONUS_LABEL[opponent] || "-"
  const pct = stats?.bonusPercent ?? 0
  return `+${pct.toFixed(1)}% ${reward}`
}

function buildSetupTableConfig(snapshot: IpvgoDashboardSnapshot): ReactTableConfig {
  const playingKey = setupCellKey(snapshot.opponent, snapshot.boardSize as IpvgoBoardSize)
  const displayKey = snapshot.deferredSetup
    ? setupCellKey(snapshot.deferredSetup.opponent, snapshot.deferredSetup.boardSize)
    : playingKey

  return {
    title: snapshot.lockedOpponent ? "Setup (A=target, On=click)" : "Setup (A=auto, On=click)",
    columns: [
      col("On", "center", 3),
      col("Faction", "left", 22),
      col("Reward", "left", 26),
      col("Sims", "right", 5),
      col("NP", "right", 5),
      col("Pay", "right", 4),
      ...IPVGO_BOARD_SIZES.map((size) => col(String(size), "center", 3)),
    ],
    rows: IPVGO_OPPONENTS.map((faction) => [
      snapshot.factionEnabled[faction] === false ? "off" : "on",
      factionRecordLabel(faction, snapshot, {
        auto:
          faction === snapshot.autoOpponent &&
          (snapshot.lockedOpponent != null || snapshot.factionEnabled[faction] !== false),
      }),
      factionRewardLabel(faction, snapshot),
      String(snapshot.factionSims[faction] ?? "-"),
      formatNodePower(snapshot, faction),
      factionPayLabel(snapshot, faction),
      ...IPVGO_BOARD_SIZES.map((size) => {
        // The hidden faction's subnet is always 19x19, so there is no size to choose.
        if (faction === IPVGO_HIDDEN_OPPONENT) return "-"
        const cellKey = setupCellKey(faction, size)
        const queued = cellKey === displayKey
        const marker = queued ? (snapshot.deferredSetup ? ">" : "*") : ""
        return marker
      }),
    ]),
  }
}

function factionSimsFor(snapshot: IpvgoDashboardSnapshot, faction: GoOpponent): number {
  return snapshot.factionSims[faction] ?? snapshot.iterations
}

function IpvgoSetupPicker(props: { snapshot: IpvgoDashboardSnapshot }): ReactNode {
  const React = getReact()
  const { snapshot } = props
  const layout = mergeTailLayout()
  const config = buildSetupTableConfig(snapshot)
  const { columns } = config
  const playingKey = setupCellKey(snapshot.opponent, snapshot.boardSize as IpvgoBoardSize)
  const deferredKey = snapshot.deferredSetup
    ? setupCellKey(snapshot.deferredSetup.opponent, snapshot.deferredSetup.boardSize)
    : null
  const displayKey = deferredKey ?? playingKey

  const headerCells = columns.map((column, idx) =>
    React.createElement("th", { key: `h-${idx}`, style: headerCellStyle(layout) }, column.header)
  )

  const bodyRows = IPVGO_OPPONENTS.map((faction, rowIdx) => {
    const enabled = snapshot.factionEnabled[faction] !== false
    const autoTarget = (enabled || snapshot.lockedOpponent != null) && faction === snapshot.autoOpponent
    const cells = [
      React.createElement(
        "td",
        {
          key: "on",
          style: {
            ...cellStyle(layout, { highlight: !enabled, selectedRow: !enabled }, "center"),
            cursor: "pointer",
            opacity: enabled ? "1" : "0.45",
          },
          onClick: () => queueFactionEnabledToggle(faction),
        },
        enabled ? "on" : "off"
      ),
      React.createElement(
        "td",
        {
          key: "name",
          style: {
            ...cellStyle(layout, { selectedRow: snapshot.opponent === faction }, "left"),
            opacity: enabled ? "1" : "0.45",
          },
        },
        factionRecordLabel(faction, snapshot, { auto: autoTarget })
      ),
      React.createElement(
        "td",
        {
          key: "reward",
          style: {
            ...cellStyle(layout, { selectedRow: snapshot.opponent === faction }, "left"),
            opacity: enabled ? "1" : "0.45",
          },
        },
        factionRewardLabel(faction, snapshot)
      ),
      React.createElement(
        "td",
        {
          key: "sims",
          style: {
            ...cellStyle(layout, { selectedRow: snapshot.opponent === faction }, "right"),
            opacity: enabled ? "1" : "0.45",
          },
        },
        String(factionSimsFor(snapshot, faction))
      ),
      React.createElement(
        "td",
        {
          key: "np",
          style: {
            ...cellStyle(layout, { highlight: autoTarget, selectedRow: autoTarget }, "right"),
            opacity: enabled ? "1" : "0.45",
          },
        },
        formatNodePower(snapshot, faction)
      ),
      React.createElement(
        "td",
        {
          key: "pay",
          style: {
            ...cellStyle(layout, { selectedRow: snapshot.opponent === faction }, "right"),
            opacity: enabled ? "1" : "0.45",
          },
        },
        factionPayLabel(snapshot, faction)
      ),
      ...IPVGO_BOARD_SIZES.map((size) => {
        // The hidden faction's subnet is always 19x19, so there is no size to start.
        if (faction === IPVGO_HIDDEN_OPPONENT) {
          return React.createElement(
            "td",
            {
              key: `size-${size}`,
              style: { ...cellStyle(layout, {}, "center"), opacity: "0.45" },
            },
            "-"
          )
        }
        const cellKey = setupCellKey(faction, size)
        const selected = cellKey === displayKey
        const marker = selected ? (snapshot.deferredSetup ? ">" : "*") : ""
        return React.createElement(
          "td",
          {
            key: `size-${size}`,
            style: {
              ...cellStyle(layout, { highlight: selected, selectedRow: selected }, "center"),
              cursor: "pointer",
            },
            onClick: () =>
              queueSetupBoardClick(faction, size, factionSimsFor(snapshot, faction), playingKey, deferredKey, cellKey),
          },
          marker
        )
      }),
    ]
    return React.createElement("tr", { key: `faction-${rowIdx}` }, ...cells)
  })

  const table = React.createElement(
    "table",
    {
      style: {
        borderCollapse: "collapse",
        tableLayout: "fixed",
        width: "max-content",
        margin: "0",
        fontFamily: "monospace",
        fontSize: `${layout.fontSizePx}px`,
      },
    },
    React.createElement("thead", null, React.createElement("tr", null, ...headerCells)),
    React.createElement("tbody", null, ...bodyRows)
  )

  return React.createElement(
    "div",
    { style: { display: "block", margin: "0 0 4px 0", padding: "0" } },
    React.createElement(
      "div",
      {
        style: {
          fontFamily: "monospace",
          fontSize: `${layout.fontSizePx}px`,
          lineHeight: `${layout.fontSizePx + 4}px`,
          marginBottom: "4px",
          fontWeight: "bold",
        },
      },
      "=== Setup ==="
    ),
    table
  )
}

function buildSetupPickerReact(snapshot: IpvgoDashboardSnapshot): ReactNode {
  const React = getReact()
  return React.createElement(IpvgoSetupPicker, { snapshot })
}

function setupPickerSize(snapshot: IpvgoDashboardSnapshot): { widthPx: number; heightPx: number } {
  const layout = mergeTailLayout()
  const setupConfig = buildSetupTableConfig(snapshot)
  const setupWidthPx = computeReactTableWidthPx(setupConfig, layout)
  const setupHeightPx = estimateReactTableHeightPx({ layout, ...setupConfig }, layout, setupWidthPx)
  return { widthPx: setupWidthPx, heightPx: setupHeightPx + 4 }
}

function buildStatusTable(snapshot: IpvgoDashboardSnapshot): ReactTableConfig {
  return {
    title: "IPvGO",
    columns: [col("", "left", 10), col("", "left", 18)],
    rows: [
      ["Match", `${snapshot.opponent} ${snapshot.boardSize}x${snapshot.boardSize} / ${snapshot.iterations} sims`],
      [
        snapshot.lockedOpponent ? "Locked" : "Auto",
        `${snapshot.autoOpponent} (x${factionPayLabel(snapshot, snapshot.autoOpponent)})`,
      ],
      ["Turn", snapshot.currentPlayer],
      [
        "Score",
        `B ${snapshot.blackScore.toFixed(1)} / W ${snapshot.whiteScore.toFixed(1)} (${scoreLeadText(snapshot.blackScore, snapshot.whiteScore)})`,
      ],
      ["Move", String(snapshot.moveNumber)],
      ["Legal", String(snapshot.legalCount)],
    ],
    separatorAfter: [1],
  }
}

function buildRecordTable(snapshot: IpvgoDashboardSnapshot): ReactTableConfig {
  const streak = formatStreak(snapshot.winStreak)
  const highlightCells = new Set<string>()
  if (snapshot.winStreak > 0) highlightCells.add("0,2")
  if (snapshot.winStreak < 0) highlightCells.add("0,2")

  return {
    title: "Record",
    columns: [col("Wins", "right", 6), col("Losses", "right", 6), col("Streak", "right", 8), col("Played", "right", 6)],
    rows: [[String(snapshot.wins), String(snapshot.losses), streak, String(snapshot.wins + snapshot.losses)]],
    highlightCells,
  }
}

/** A p(win) drop the position caused, and one only the shallower search caused. */
const POSITION_DROP = "#ff6b6b"
const SEARCH_DROP = "#e8b339"

/**
 * The move list beside the board, with the columns the bench GUI shows for a game: what we
 * played, the search behind it (value, depth, nodes, time), then White's answer. `flat` is the
 * only bench column missing, because the in-game call runs one search - the depth column stands
 * in for it: a value drop with an unchanged depth came from the position, one with a shallower
 * depth is the search.
 */
function buildCurrentGameTable(snapshot: IpvgoDashboardSnapshot, maxRows = MAX_MOVE_ROWS): ReactTableConfig {
  const moves = [...snapshot.gameMoves].sort((a, b) => a.number - b.number).slice(-maxRows)
  const cellColors: Record<string, string> = {}
  const rows = moves.map((row, idx) => {
    const next = moves[idx + 1]
    if (row.value != null && next?.value != null && row.value - next.value > 0.15) {
      const shallower = row.depth != null && next.depth != null && next.depth < row.depth
      cellColors[`${idx},2`] = shallower ? SEARCH_DROP : POSITION_DROP
    }
    return [
      String(row.number),
      row.black || "-",
      row.value == null ? "-" : row.value.toFixed(3),
      row.depth == null ? "-" : String(row.depth),
      row.blackSims == null ? "-" : String(row.blackSims),
      row.blackMs == null ? "-" : String(Math.round(row.blackMs)),
      row.white || "-",
      formatOppTime(row),
    ]
  })

  const lastMoveRow = moves.filter((row) => !row.result).at(-1)
  const selectedRowIndex = lastMoveRow ? moves.findIndex((row) => row.number === lastMoveRow.number) : undefined

  return {
    title: "Current game",
    columns: [
      col("#", "right", 3),
      col("Us", "left", 16),
      col("p(win)", "right", 6),
      col("depth", "right", 5),
      col("nodes", "right", 6),
      col("ms", "right", 5),
      col("Opp", "left", 6),
      col("Opp ms", "right", 5),
    ],
    rows: rows.length > 0 ? rows : [["-", "-", "-", "-", "-", "-", "-", "-"]],
    cellColors,
    selectedRowIndex: selectedRowIndex !== undefined && selectedRowIndex >= 0 ? selectedRowIndex : undefined,
  }
}

function parseOpponentPoint(lastOpponentMove?: string): { x: number; y: number } | undefined {
  if (!lastOpponentMove) return undefined
  return parseIpvgoPoint(lastOpponentMove)
}

function cellHighlight(
  x: number,
  y: number,
  lastOurMove: IpvgoMove | undefined,
  opponentPoint: { x: number; y: number } | undefined
): CellHighlight | undefined {
  const ourPlay = lastOurMove?.type === "move" && lastOurMove.x === x && lastOurMove.y === y
  const oppPlay = opponentPoint?.x === x && opponentPoint?.y === y

  if (ourPlay) return "our"
  if (oppPlay) return "opp"
  return undefined
}

function buildBoardReact(board: IpvgoBoard, lastOurMove?: IpvgoMove, lastOpponentMove?: string): ReactNode {
  const React = getReact()

  if (board.length === 0) {
    return buildTextBlockMinimal("(no board yet)")
  }

  const size = board.length
  const opponentPoint = parseOpponentPoint(lastOpponentMove)

  const headerRow = React.createElement(
    "div",
    { key: "header", style: { display: "flex", flexDirection: "row" } },
    buildEmptyCell("corner"),
    ...Array.from({ length: size }, (_, x) => buildCoordCell(columnLabel(x), `hx-${x}`))
  )

  // API y=0 is bottom; top row is y=size-1. Labels match in-game coords (A.5 at top-left on 5x5).
  const rows = Array.from({ length: size }, (_, displayRow) => {
    const y = size - 1 - displayRow
    const stones = Array.from({ length: size }, (_, x) => {
      const highlight = cellHighlight(x, y, lastOurMove, opponentPoint)
      return buildBoardCell(board, x, y, highlight, `${x}-${y}`)
    })
    return React.createElement(
      "div",
      { key: `row-${y}`, style: { display: "flex", flexDirection: "row" } },
      buildCoordCell(rowLabel(y), `hy-${y}`),
      ...stones
    )
  })

  return React.createElement(
    "div",
    {
      style: {
        display: "inline-block",
        fontFamily: "monospace",
        margin: "0 0 4px 0",
        lineHeight: 0,
      },
    },
    headerRow,
    ...rows
  )
}

function buildTextBlockMinimal(text: string): ReactNode {
  const React = getReact()
  return React.createElement(
    "pre",
    {
      style: {
        fontFamily: "monospace",
        fontSize: "12px",
        lineHeight: "16px",
        margin: "0 0 4px 0",
        padding: "0",
        whiteSpace: "pre-wrap",
      },
    },
    text
  )
}

/**
 * Board on the left, move list on the right. They are one section rather than two stacked ones
 * because the board is a fixed-width block and the list is tall - below it, the right half of
 * the window was empty for the whole game.
 */
function buildBoardWithMoves(snapshot: IpvgoDashboardSnapshot): {
  node: ReactNode
  widthPx: number
  heightPx: number
} {
  const React = getReact()
  const layout = mergeTailLayout()
  const board = buildBoardReact(snapshot.board, snapshot.lastOurMove, snapshot.lastOpponentMove)
  const boardBox = boardGridSizePx(snapshot.board.length || snapshot.boardSize)
  // The list is trimmed to the rows that fit beside the board, so the two halves end together
  // instead of the board sitting above a column of empty space.
  const titlePx = layout.fontSizePx + 8
  const rowsThatFit = Math.max(
    6,
    Math.floor((boardBox.heightPx - titlePx - layout.headerRowHeightPx) / layout.bodyRowHeightPx)
  )
  const moves = buildCurrentGameTable(snapshot, rowsThatFit)
  const movesWidthPx = computeReactTableWidthPx(moves)
  const movesHeightPx = estimateReactTableHeightPx(moves)
  const gapPx = 12
  return {
    node: React.createElement(
      "div",
      {
        style: {
          display: "flex",
          flexDirection: "row",
          alignItems: "flex-start",
          gap: `${gapPx}px`,
          margin: "0 0 4px 0",
        },
      },
      board,
      buildReactTable(moves)
    ),
    widthPx: boardBox.widthPx + gapPx + movesWidthPx,
    heightPx: Math.max(boardBox.heightPx, movesHeightPx),
  }
}

/**
 * Keys for the two opaque React sections of the dashboard. The main loop renders many times per
 * game turn, so without a key every one of those is a full React pass over the board and the
 * picker — which is what made clicks in the ipvgo tail feel laggy.
 */
function tableSignature(config: ReactTableConfig): string {
  const columns = config.columns.map(
    (column) => `${column.header}\u0000${column.align ?? ""}\u0000${column.minWidth ?? ""}`
  )
  const rows = config.rows.map((row) => row.join("\u0000"))
  const highlights = config.highlightCells ? [...config.highlightCells].sort().join(",") : ""
  const colors = config.cellColors
    ? Object.keys(config.cellColors)
        .sort()
        .map((key) => `${key}=${config.cellColors![key]}`)
        .join(",")
    : ""
  return `${config.title ?? ""}\u0002${columns.join("\u0002")}\u0002${rows.join("\u0001")}\u0002${highlights}\u0002${colors}\u0002${config.selectedRowIndex ?? ""}`
}

function setupSignature(snapshot: IpvgoDashboardSnapshot): string {
  const deferred = snapshot.deferredSetup
    ? `${snapshot.deferredSetup.opponent}:${snapshot.deferredSetup.boardSize}:${snapshot.deferredSetup.iterations}`
    : ""
  return [
    tableSignature(buildSetupTableConfig(snapshot)),
    snapshot.opponent,
    snapshot.boardSize,
    snapshot.lockedOpponent ?? "",
    snapshot.autoOpponent,
    snapshot.iterations,
    deferred,
    JSON.stringify(snapshot.factionSims),
    JSON.stringify(snapshot.factionEnabled),
    JSON.stringify(snapshot.nodePowerByFaction),
    JSON.stringify(snapshot.factionGains),
    // Win/loss labels and faction rewards come from the cached stats, not from the table config.
    JSON.stringify(snapshot.opponentStats),
  ].join("\u0003")
}

function boardSignature(snapshot: IpvgoDashboardSnapshot): string {
  const moves = snapshot.gameMoves
    .map(
      (move) =>
        `${move.number}/${move.black}/${move.value ?? ""}/${move.depth ?? ""}/${move.blackSims ?? ""}/${move.blackMs ?? ""}/${move.white}/${move.whiteMs ?? ""}/${move.result === true ? 1 : 0}`
    )
    .join(";")
  const last =
    snapshot.lastOurMove == null
      ? ""
      : snapshot.lastOurMove.type === "pass"
        ? "pass"
        : `${snapshot.lastOurMove.x},${snapshot.lastOurMove.y}`
  return `${snapshot.boardSize}\u0001${snapshot.board.join("|")}\u0001${last}\u0001${snapshot.lastOpponentMove ?? ""}\u0001${moves}`
}

/** Opaque dashboard nodes, rebuilt only when their signature moves (the loop renders many times per turn). */
let cachedSetupPicker: { key: string; node: ReactNode; size: { widthPx: number; heightPx: number } } | null = null
let cachedBoardRow: { key: string; node: ReactNode; size: { widthPx: number; heightPx: number } } | null = null

function populateDashboard(ns: NS, log: ScriptLogBuilder, snapshot: IpvgoDashboardSnapshot): void {
  const setupKey = setupSignature(snapshot)
  if (cachedSetupPicker?.key !== setupKey) {
    cachedSetupPicker = { key: setupKey, node: buildSetupPickerReact(snapshot), size: setupPickerSize(snapshot) }
  }
  log.react(cachedSetupPicker.node, cachedSetupPicker.size, setupKey)
  log.table(buildStatusTable(snapshot))
  log.table(buildRecordTable(snapshot))

  const boardKey = boardSignature(snapshot)
  if (cachedBoardRow?.key !== boardKey) {
    const row = buildBoardWithMoves(snapshot)
    cachedBoardRow = { key: boardKey, node: row.node, size: { widthPx: row.widthPx, heightPx: row.heightPx } }
  }
  log.react(cachedBoardRow.node, cachedBoardRow.size, boardKey)
}

export function enrichSnapshotWithFactionConfig(
  ns: NS,
  snapshot: IpvgoDashboardSnapshot,
  config: IpvgoFactionConfig
): IpvgoDashboardSnapshot {
  const nodePowerByFaction = estimateNodePowerByFaction(ns, snapshot.opponentStats)
  const boardSize = Math.min(...IPVGO_BOARD_SIZES)
  const autoOpponent = pickHighestGainFaction(nodePowerByFaction, snapshot.opponentStats, config, boardSize)
  const factionGains = estimateFactionGains(nodePowerByFaction, snapshot.opponentStats, boardSize)
  const factionSims: Partial<Record<GoOpponent, number>> = {}
  const factionEnabled: Partial<Record<GoOpponent, boolean>> = {}
  for (const faction of IPVGO_OPPONENTS) {
    factionSims[faction] = getFactionSims(config, faction)
    factionEnabled[faction] = isFactionEnabled(config, faction)
  }
  return {
    ...snapshot,
    factionSims,
    factionEnabled,
    nodePowerByFaction,
    factionGains,
    autoOpponent,
    iterations: getFactionSims(config, snapshot.opponent),
  }
}

export function refreshFactionStats(snapshot: IpvgoDashboardSnapshot, ns: NS): IpvgoDashboardSnapshot {
  const allStats = ns.go.analysis.getStats()
  const opponentStats: Partial<Record<GoOpponent, IpvgoFactionStats>> = {}
  for (const faction of IPVGO_OPPONENTS) {
    const stats = allStats[faction]
    if (!stats) continue
    opponentStats[faction] = {
      wins: stats.wins ?? 0,
      losses: stats.losses ?? 0,
      winStreak: stats.winStreak ?? 0,
      bonusPercent: stats.bonusPercent ?? 0,
      bonusDescription: stats.bonusDescription ?? "",
    }
  }
  const current = opponentStats[snapshot.opponent]
  return {
    ...snapshot,
    opponentStats,
    winStreak: current?.winStreak ?? snapshot.winStreak,
    wins: current?.wins ?? snapshot.wins,
    losses: current?.losses ?? snapshot.losses,
  }
}

export async function renderIpvgoDashboard(
  ns: NS,
  log: ScriptLogBuilder,
  snapshot: IpvgoDashboardSnapshot,
  adaptive?: AdaptiveTailLogHandle
): Promise<void> {
  log.reset()
  populateDashboard(ns, log, snapshot)
  if (adaptive) {
    await adaptive.render(ns, log)
  } else {
    await log.render(ns)
  }
}

export function applyIpvgoSetupChange(
  ns: NS,
  snapshot: IpvgoDashboardSnapshot,
  pending: IpvgoSetupSelection | null,
  options?: { forceReset?: boolean }
): { snapshot: IpvgoDashboardSnapshot; changed: boolean } {
  if (!pending) return { snapshot, changed: false }
  if (
    !options?.forceReset &&
    pending.opponent === snapshot.opponent &&
    pending.boardSize === snapshot.boardSize &&
    pending.iterations === snapshot.iterations
  ) {
    return { snapshot, changed: false }
  }

  const boardChanged = pending.opponent !== snapshot.opponent || pending.boardSize !== snapshot.boardSize
  const needsReset = boardChanged || options?.forceReset === true

  if (needsReset) {
    ns.go.resetBoardState(pending.opponent, pending.boardSize)
  }

  const phase = needsReset
    ? `${pending.opponent} ${pending.boardSize}x${pending.boardSize}`
    : `Sims ${pending.iterations}`

  const next = refreshFactionStats(
    {
      ...snapshot,
      opponent: pending.opponent,
      boardSize: pending.boardSize,
      iterations: pending.iterations,
      deferredSetup: null,
      ...(needsReset
        ? {
            moveNumber: 0,
            gameMoves: [],
            lastOurMove: undefined,
            lastOpponentMove: undefined,
            thinkMs: 0,
            sims: 0,
            thinking: false,
          }
        : {}),
      phase,
    },
    ns
  )
  return { snapshot: next, changed: true }
}

export function syncDeferredSetupSnapshot(snapshot: IpvgoDashboardSnapshot): IpvgoDashboardSnapshot {
  const deferred = getDeferredSetup()
  const prev = snapshot.deferredSetup
  const same =
    (deferred == null && prev == null) ||
    (deferred != null &&
      prev != null &&
      deferred.opponent === prev.opponent &&
      deferred.boardSize === prev.boardSize &&
      deferred.iterations === prev.iterations)
  if (same) return snapshot
  return { ...snapshot, deferredSetup: deferred ?? undefined }
}
