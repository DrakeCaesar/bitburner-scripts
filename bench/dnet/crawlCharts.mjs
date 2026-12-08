import baseline from "./crawlBatchBaseline.json"

const bySeed = new Map(baseline.results.map((r) => [r.seed, r]))
const baseColor = "#8ab4f8",
  runColor = "#60dfae",
  slower = "#ffab77"
const width = 540,
  left = 43,
  right = 514

function svg(tag, attrs, text) {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag)
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v)
  if (text !== undefined) el.textContent = text
  return el
}

function plot(container, title, caption) {
  const figure = document.createElement("figure")
  const heading = document.createElement("h3")
  heading.textContent = title
  const chart = svg("svg", { viewBox: `0 0 ${width} 164`, role: "img", "aria-label": title })
  const note = document.createElement("figcaption")
  note.textContent = caption
  figure.append(heading, chart, note)
  container.append(figure)
  return chart
}

function gridLine(chart, y, label) {
  chart.append(
    svg("line", { x1: left, x2: right, y1: y, y2: y, stroke: "#424242" }),
    svg("text", { x: left - 5, y: y + 4, "text-anchor": "end" }, label)
  )
}

function label(chart, x, text) {
  chart.append(svg("text", { x, y: 157, "text-anchor": "middle" }, text))
}

export const delays = [null, 0, 1000, 2000, 3000, 4000, 5000, 6000]
export const delayLabel = (ms) => (ms === null ? "Off" : `${ms / 1000} s`)
const colors = [baseColor, runColor, "#ffab77", "#de92ff", "#ff8ba4", "#e7d574", "#74d7ee", "#bccd95"]

export function drawSweep(rows, charts, results, limitMs) {
  rows.replaceChildren()
  charts.replaceChildren()
  const control = new Map(results.filter((r) => r.fallbackDelayMs === null).map((r) => [r.seed, r]))
  const cdf = plot(
    charts,
    "Time to labyrinth exit by delay",
    "Share of finished runs solved by each time. Errors and timeouts remain in the denominator. Line colors match the delay labels; off is dashed."
  )
  for (const pct of [0, 50, 100]) gridLine(cdf, 133 - pct * 1.14, `${pct}%`)
  for (const f of [0, 0.5, 1]) label(cdf, left + (right - left) * f, `${(limitMs * f) / 1000} s`)
  delays.forEach((delay, i) => {
    const arm = results.filter((r) => r.fallbackDelayMs === delay)
    const solved = arm.filter((r) => r.status === "solved").sort((a, b) => a.elapsedMs - b.elapsedMs)
    const paired = solved.filter((r) => control.get(r.seed)?.status === "solved")
    const delta = paired.reduce((sum, r) => sum + r.elapsedMs - control.get(r.seed).elapsedMs, 0)
    const metrics = arm.map((r) => r.analysis?.fallback).filter(Boolean)
    const total = (key) => (metrics.length ? metrics.reduce((sum, f) => sum + f[key], 0) : "—")
    const row = rows.insertRow()
    row.dataset.delay = delay ?? "off"
    for (const value of [
      delayLabel(delay),
      arm.length,
      solved.length,
      arm.filter((r) => r.status === "error").length,
      arm.filter((r) => r.status === "timeout").length,
      paired.length,
      paired.length ? (delta / paired.length / 1000).toFixed(3) : "—",
      total("sent"),
      total("contributions"),
      total("moves"),
    ])
      row.insertCell().textContent = value
    row.cells[0].style.color = colors[i]
    if (!arm.length) return
    let path = `M${left},133`
    solved.forEach((r, k) => {
      path += ` H${left + ((right - left) * r.elapsedMs) / limitMs} V${133 - (114 * (k + 1)) / arm.length}`
    })
    const line = svg("path", {
      d: path + ` H${right}`,
      stroke: colors[i],
      fill: "none",
      "stroke-width": i ? 2 : 4,
      "stroke-dasharray": i ? "none" : "6 4",
    })
    line.append(svg("title", {}, `Fallback ${delayLabel(delay)}`))
    cdf.append(line)
  })
}

export function drawComparison(container, results) {
  container.replaceChildren()
  const pairs = results
    .filter(
      (r) =>
        r.scenario === baseline.scenario &&
        (r.limitMs ?? 600000) === 600000 &&
        r.revision === baseline.revision &&
        r.startingCharisma === baseline.startingCharisma &&
        bySeed.has(r.seed)
    )
    .map((r) => [bySeed.get(r.seed), r])
    .sort((a, b) => a[1].seed - b[1].seed)
  const summary = document.createElement("p")
  container.append(summary)
  if (!pairs.length) {
    summary.textContent = `Reference: seeds 1–100 · charisma ${baseline.startingCharisma} · ${baseline.scenario} · game ${baseline.revision}. No matching completed seeds yet.`
    return
  }
  const both = pairs.filter(([a, b]) => a.status === "solved" && b.status === "solved")
  const gained = pairs.filter(([a, b]) => a.status !== "solved" && b.status === "solved").length
  const lost = pairs.filter(([a, b]) => a.status === "solved" && b.status !== "solved").length
  const deltas = both.map(([a, b]) => b.elapsedMs - a.elapsedMs)
  const mean = deltas.length ? (deltas.reduce((a, b) => a + b, 0) / deltas.length / 1000).toFixed(2) + " s" : "n/a"
  summary.textContent = `Baseline ${baseline.crawler} · ${pairs.length}/${results.length} finished seeds comparable · ${gained} newly solved · ${lost} no longer solved · mean change on ${both.length} shared solves: ${mean}`
  const cards = document.createElement("div")
  cards.className = "chart-cards"
  container.append(cards)

  const cdf = plot(
    cards,
    "Time to labyrinth exit",
    "Higher is better. Blue dashed: baseline. Green solid: current. Timeouts and errors stay in the denominator."
  )
  for (const pct of [0, 50, 100]) gridLine(cdf, 133 - pct * 1.14, `${pct}%`)
  for (const t of [0, 300, 600]) label(cdf, left + ((right - left) * t) / 600, `${t} s`)
  for (const i of [0, 1]) {
    const times = pairs
      .map((p) => p[i])
      .filter((r) => r.status === "solved")
      .map((r) => r.elapsedMs)
      .sort((a, b) => a - b)
    let path = `M${left},133`
    times.forEach((t, k) => {
      path += ` H${left + ((right - left) * t) / 600000} V${133 - (114 * (k + 1)) / pairs.length}`
    })
    cdf.append(
      svg("path", {
        d: path + ` H${right}`,
        stroke: i ? runColor : baseColor,
        fill: "none",
        "stroke-width": i ? 2 : 4,
        "stroke-dasharray": i ? "none" : "6 4",
      })
    )
  }
  if (!both.length) return
  const delta = plot(
    cards,
    "Change by seed",
    "Current minus baseline in simulated seconds. Below zero is faster. Hover a bar for its seed and exact change."
  )
  const bound = Math.max(1, ...deltas.map((d) => Math.abs(d) / 1000))
  for (const n of [-1, 0, 1]) gridLine(delta, 76 - n * 56, `${(bound * n).toFixed(0)}`)
  const step = (right - left) / both.length
  deltas.forEach((d, i) => {
    const h = (Math.abs(d / 1000) / bound) * 56
    const bar = svg("rect", {
      x: left + i * step,
      y: d > 0 ? 76 - h : 76,
      width: Math.max(0.5, step * 0.9),
      height: Math.max(1, h),
      fill: d > 0 ? slower : runColor,
    })
    bar.append(svg("title", {}, `Seed ${both[i][1].seed}: ${(d / 1000).toFixed(3)} s`))
    delta.append(bar)
  })
  label(delta, (left + right) / 2, `Shared solves ordered by seed (${both[0][1].seed}–${both.at(-1)[1].seed})`)

  const cost = plot(
    cards,
    "RAM clearing cost",
    "Mean worker-seconds per shared solve. P1: remote worker space. P2: local stasis space. P3: idle cleanup. Blue: baseline; green: current."
  )
  const priorities = ["reallocP1", "reallocP2", "reallocP3"]
  const values = priorities.map((key) =>
    [0, 1].map((side) => both.reduce((sum, p) => sum + (p[side].workerMs[key] ?? 0), 0) / both.length / 1000)
  )
  const max = Math.max(1, ...values.flat())
  for (const frac of [0, 0.5, 1]) gridLine(cost, 133 - 114 * frac, `${(max * frac).toFixed(0)}`)
  values.forEach((v, i) => {
    const x = left + ((right - left) * (i + 0.5)) / 3
    label(cost, x, `P${i + 1}`)
    v.forEach((s, j) => {
      const bar = svg("rect", {
        x: x - 29 + j * 30,
        y: 133 - (s / max) * 114,
        width: 28,
        height: (s / max) * 114,
        fill: j ? runColor : baseColor,
      })
      bar.append(svg("title", {}, `${j ? "Current" : "Baseline"}: ${s.toFixed(2)} worker-seconds`))
      cost.append(bar)
    })
  })
}
