import type { LabyrinthCellWalls, LabyrinthDir, LabyrinthWallSide } from "./types.js"

export const LABYRINTH_DIRS: Record<LabyrinthDir, [number, number]> = {
  n: [0, -2],
  e: [2, 0],
  s: [0, 2],
  w: [-2, 0],
}

export const LABYRINTH_OPPOSITE: Record<LabyrinthDir, LabyrinthDir> = {
  n: "s",
  e: "w",
  s: "n",
  w: "e",
}

export const DIR_TO_WALL: Record<LabyrinthDir, LabyrinthWallSide> = {
  n: "north",
  e: "east",
  s: "south",
  w: "west",
}

export const WALL_ORDER: readonly LabyrinthDir[] = ["n", "e", "s", "w"]

export function cellKey(x: number, y: number): string {
  return `${x},${y}`
}

export function parseCellKey(key: string): [number, number] | null {
  const [xs, ys] = key.split(",")
  const x = Number(xs)
  const y = Number(ys)
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null
  return [x, y]
}

export function cellExplored(map: Record<string, LabyrinthCellWalls>, key: string): boolean {
  return map[key]?.seen === true
}

function passable(map: Record<string, LabyrinthCellWalls>, x: number, y: number, dir: LabyrinthDir): boolean {
  const walls = map[cellKey(x, y)]
  const wallKey = DIR_TO_WALL[dir]
  return walls?.seen === true && walls[wallKey] === true
}

/** Any explored cell with an open edge into an unseen cell. */
export function globalFrontierRemaining(map: Record<string, LabyrinthCellWalls>): boolean {
  for (const [key, walls] of Object.entries(map)) {
    if (!walls.seen) continue
    const pos = parseCellKey(key)
    if (!pos) continue
    const [x, y] = pos
    for (const dir of WALL_ORDER) {
      const wallKey = DIR_TO_WALL[dir]
      if (walls[wallKey] !== true) continue
      const [dx, dy] = LABYRINTH_DIRS[dir]
      if (!cellExplored(map, cellKey(x + dx, y + dy))) return true
    }
  }
  return false
}

/** Unexplored cells reachable in one open step from any explored cell. */
export function frontierCells(map: Record<string, LabyrinthCellWalls>): string[] {
  const out = new Set<string>()
  for (const [key, walls] of Object.entries(map)) {
    if (!walls.seen) continue
    const pos = parseCellKey(key)
    if (!pos) continue
    const [x, y] = pos
    for (const dir of WALL_ORDER) {
      const wallKey = DIR_TO_WALL[dir]
      if (walls[wallKey] !== true) continue
      const [dx, dy] = LABYRINTH_DIRS[dir]
      const nkey = cellKey(x + dx, y + dy)
      if (!cellExplored(map, nkey)) out.add(nkey)
    }
  }
  return [...out].sort()
}

function canStepToTarget(
  map: Record<string, LabyrinthCellWalls>,
  x: number,
  y: number,
  targetX: number,
  targetY: number
): boolean {
  for (const dir of WALL_ORDER) {
    const [dx, dy] = LABYRINTH_DIRS[dir]
    if (x + dx !== targetX || y + dy !== targetY) continue
    if (passable(map, x, y, dir)) return true
  }
  return false
}

/** Explored-room path from start to a frontier claim (includes the claim cell). */
export function bfsPathToClaim(
  map: Record<string, LabyrinthCellWalls>,
  startX: number,
  startY: number,
  targetX: number,
  targetY: number
): [number, number][] | null {
  const startKey = cellKey(startX, startY)
  if (!cellExplored(map, startKey)) return null
  if (startX === targetX && startY === targetY) return [[startX, startY]]

  const parent = new Map<string, string | null>()
  parent.set(startKey, null)
  const queue: string[] = [startKey]
  let goalKey: string | null = null

  while (queue.length > 0) {
    const key = queue.shift()!
    const pos = parseCellKey(key)
    if (!pos) continue
    const [x, y] = pos
    if (canStepToTarget(map, x, y, targetX, targetY)) {
      goalKey = key
      break
    }
    for (const dir of WALL_ORDER) {
      if (!passable(map, x, y, dir)) continue
      const [dx, dy] = LABYRINTH_DIRS[dir]
      const nkey = cellKey(x + dx, y + dy)
      if (!cellExplored(map, nkey) || parent.has(nkey)) continue
      parent.set(nkey, key)
      queue.push(nkey)
    }
  }

  if (goalKey == null) return null

  const path: [number, number][] = []
  let cur: string | null = goalKey
  while (cur != null) {
    const pos = parseCellKey(cur)
    if (!pos) break
    path.unshift(pos)
    cur = parent.get(cur) ?? null
  }
  path.push([targetX, targetY])
  return path
}

/** Grid corridor cell between two adjacent logical room cells. */
export function corridorGridBetween(
  minX: number,
  minY: number,
  from: [number, number],
  to: [number, number]
): [number, number] | null {
  const toGrid = (x: number, y: number): [number, number] => [((x - minX) / 2) * 2, ((y - minY) / 2) * 2]
  const [gx1, gy1] = toGrid(from[0], from[1])
  const [gx2, gy2] = toGrid(to[0], to[1])
  if (gx2 > gx1) return [gy1, gx1 + 1]
  if (gx2 < gx1) return [gy1, gx1 - 1]
  if (gy2 > gy1) return [gy1 + 1, gx1]
  if (gy2 < gy1) return [gy1 - 1, gx1]
  return null
}

export type MapGridChar = "wall" | "open" | "unknown" | "worker" | "frontier" | "claimed" | "goal"

export interface BuildMapGridOptions {
  /** Unexplored logical cell keys on the exploration frontier. */
  frontier?: readonly string[]
  /** Frontier cell key -> worker host owning the claim. */
  claims?: Record<string, string>
  /** Stable host order for A-Z letter assignment (defaults to sorted session keys). */
  workerHostOrder?: readonly string[]
  /** Goal cell from labradar (rendered as X). */
  goal?: [number, number] | null
  /**
   * Full room extents (logical coordinates) when the labyrinth's size is known, so the whole maze is
   * in view even before anything is explored.
   */
  roomBounds?: { minX: number; maxX: number; minY: number; maxY: number }
}

export interface MapRoutePath {
  letter: string
  /** Grid coordinates (gx, gy) through rooms and corridor cells. */
  points: [number, number][]
}

export interface MapGrid {
  minX: number
  minY: number
  width: number
  height: number
  /** Row-major grid of cell kinds (includes wall corridors between cells). */
  cells: MapGridChar[][]
  /** Worker markers at logical cell keys. */
  workerMarkers: Map<string, string>
  /** Claimed frontier logical cell key (route target, no letter). */
  claimTargets: Set<string>
  /** Worker route polylines in grid coordinates. */
  routePaths: MapRoutePath[]
}

const WORKER_LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"

export function sessionDisplayCoords(sess: {
  coords: [number, number] | null
  lastCoords: [number, number] | null
}): [number, number] | null {
  return sess.coords ?? sess.lastCoords
}

export function buildMapGrid(
  map: Record<string, LabyrinthCellWalls>,
  sessions: Record<string, { coords: [number, number] | null; lastCoords?: [number, number] | null }>,
  options?: BuildMapGridOptions
): MapGrid | null {
  const known = new Set<string>()
  for (const [k, cell] of Object.entries(map)) {
    if (cell.seen) known.add(k)
  }

  const frontierSet = new Set(options?.frontier ?? [])
  const goalKey = options?.goal != null ? cellKey(options.goal[0], options.goal[1]) : null
  for (const k of frontierSet) known.add(k)
  if (options?.goal != null) {
    known.add(cellKey(options.goal[0], options.goal[1]))
  }

  const workerMarkers = new Map<string, string>()
  const claimTargets = new Set<string>()
  const routePaths: MapRoutePath[] = []
  const workers =
    options?.workerHostOrder != null && options.workerHostOrder.length > 0
      ? [...options.workerHostOrder]
      : Object.keys(sessions).sort()
  const letterForHost = new Map<string, string>()
  for (let i = 0; i < workers.length; i++) {
    const host = workers[i]!
    letterForHost.set(host, WORKER_LETTERS[i] ?? String(i + 1))
  }

  for (let i = 0; i < workers.length; i++) {
    const host = workers[i]!
    const sess = sessions[host]
    if (!sess) continue
    const pos = sessionDisplayCoords({
      coords: sess.coords,
      lastCoords: sess.lastCoords ?? null,
    })
    if (!pos) continue
    const k = cellKey(pos[0], pos[1])
    known.add(k)
    const letter = letterForHost.get(host)!
    const prev = workerMarkers.get(k)
    workerMarkers.set(k, prev ? "*" : letter)
  }

  for (const [cell, host] of Object.entries(options?.claims ?? {})) {
    if (!frontierSet.has(cell) && cell !== goalKey) continue
    if (letterForHost.has(host)) claimTargets.add(cell)
  }

  if (known.size === 0 && options?.roomBounds == null) return null

  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  for (const k of known) {
    const pos = parseCellKey(k)
    if (!pos) continue
    const [x, y] = pos
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (y < minY) minY = y
    if (y > maxY) maxY = y
  }
  if (options?.roomBounds != null) {
    minX = Math.min(minX, options.roomBounds.minX)
    maxX = Math.max(maxX, options.roomBounds.maxX)
    minY = Math.min(minY, options.roomBounds.minY)
    maxY = Math.max(maxY, options.roomBounds.maxY)
  }
  if (!Number.isFinite(minX) || !Number.isFinite(maxX) || !Number.isFinite(minY) || !Number.isFinite(maxY)) {
    return null
  }

  minX -= 2
  maxX += 2
  minY -= 2
  maxY += 2

  const cols = Math.floor((maxX - minX) / 2) + 1
  const rows = Math.floor((maxY - minY) / 2) + 1
  if (cols <= 0 || rows <= 0) return null

  const gh = rows * 2 - 1
  const gw = cols * 2 - 1
  const cells: MapGridChar[][] = Array.from({ length: gh }, () => Array<MapGridChar>(gw).fill("unknown"))

  const toGrid = (x: number, y: number): [number, number] => [((x - minX) / 2) * 2, ((y - minY) / 2) * 2]

  for (const k of known) {
    const pos = parseCellKey(k)
    if (!pos) continue
    const [x, y] = pos
    const [gx, gy] = toGrid(x, y)
    const explored = map[k]?.seen === true
    if (workerMarkers.has(k)) {
      cells[gy]![gx] = "worker"
    } else if (options?.goal != null && x === options.goal[0] && y === options.goal[1]) {
      cells[gy]![gx] = "goal"
    } else if (!explored && claimTargets.has(k)) {
      cells[gy]![gx] = "claimed"
    } else if (!explored && frontierSet.has(k)) {
      cells[gy]![gx] = "frontier"
    } else {
      cells[gy]![gx] = "open"
    }
  }

  for (const [k, walls] of Object.entries(map)) {
    if (!walls.seen) continue
    const pos = parseCellKey(k)
    if (!pos) continue
    const [x, y] = pos
    const [gx, gy] = toGrid(x, y)
    const setEdge = (egy: number, egx: number, open: boolean | null, axis: "ns" | "ew") => {
      if (egy < 0 || egx < 0 || egy >= gh || egx >= gw) return
      if (open === true) {
        cells[egy]![egx] = "open"
        const markWall = (r: number, c: number) => {
          if (r < 0 || c < 0 || r >= gh || c >= gw) return
          if (cells[r]![c] === "unknown") cells[r]![c] = "wall"
        }
        if (axis === "ew") {
          markWall(egy - 1, egx)
          markWall(egy + 1, egx)
        } else {
          markWall(egy, egx - 1)
          markWall(egy, egx + 1)
        }
      } else if (open === false) {
        cells[egy]![egx] = "wall"
      }
    }
    setEdge(gy - 1, gx, walls.north, "ns")
    setEdge(gy + 1, gx, walls.south, "ns")
    setEdge(gy, gx + 1, walls.east, "ew")
    setEdge(gy, gx - 1, walls.west, "ew")
  }

  for (const host of workers) {
    const sess = sessions[host]
    if (!sess) continue
    const pos = sessionDisplayCoords({
      coords: sess.coords,
      lastCoords: sess.lastCoords ?? null,
    })
    if (!pos) continue

    let claimKey: string | null = null
    for (const [cell, claimHost] of Object.entries(options?.claims ?? {})) {
      if (claimHost !== host) continue
      if (frontierSet.has(cell) || cell === goalKey) {
        claimKey = cell
        break
      }
    }
    if (claimKey == null) continue
    const target = parseCellKey(claimKey)
    if (!target) continue
    if (pos[0] === target[0] && pos[1] === target[1]) continue

    const path = bfsPathToClaim(map, pos[0], pos[1], target[0], target[1])
    if (path == null || path.length < 2) continue
    const letter = letterForHost.get(host)
    if (!letter) continue

    const points: [number, number][] = []
    for (let i = 0; i < path.length; i++) {
      const [lx, ly] = path[i]!
      const [gx, gy] = toGrid(lx, ly)
      points.push([gx, gy])
      if (i < path.length - 1) {
        const corridor = corridorGridBetween(minX, minY, path[i]!, path[i + 1]!)
        if (corridor) {
          const [cy, cx] = corridor
          points.push([cx, cy])
        }
      }
    }
    if (points.length >= 2) routePaths.push({ letter, points })
  }

  return { minX, minY, width: gw, height: gh, cells, workerMarkers, claimTargets, routePaths }
}
