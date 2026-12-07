const phases = {
  discovery: "Before discovery",
  mazeActive: "Maze command in flight",
  noNeighbor: "No adjacent worker",
  neighborsBusy: "All adjacent workers on other commands",
  neighborWaiting: "Adjacent worker awaiting a command",
  neighborBetween: "Adjacent worker between commands",
}

const seconds = (ms) => (ms / 1000).toFixed(2)
const sum = (values) => values.reduce((a, b) => a + b, 0)
const add = (obj, key, n) => {
  obj[key] = (obj[key] ?? 0) + n
}

function row(body, cells) {
  const tr = body.insertRow()
  for (const cell of cells) tr.insertCell().textContent = cell
}

function breakdown(body, totals, count) {
  body.replaceChildren()
  const total = sum(Object.values(totals))
  for (const [label, ms] of Object.entries(totals)) {
    const share = total ? ms / total : 0
    row(body, [label, seconds(ms / count), `${(100 * share).toFixed(1)}%`])
    const bar = document.createElement("meter")
    bar.min = 0
    bar.max = 1
    bar.value = share
    bar.setAttribute("aria-label", `${label}: ${(100 * share).toFixed(1)}%`)
    body.lastElementChild.insertCell().append(bar)
  }
}

export function createAnalysis(panel) {
  const select = panel.querySelector("select")
  const el = (key) => panel.querySelector(`[data-part="${key}"]`)
  let runs = []
  function draw() {
    const selection = select.value
    const selected =
      selection === "all"
        ? runs
        : selection === "slow"
          ? runs.filter((r) => r.status === "solved").slice(0, 10)
          : runs.filter((r) => String(r.seed) === selection)
    const blockers = {}
    const clock = {},
      work = {}
    let firstDelay = 0,
      started = 0
    for (const r of selected) {
      for (const [key, label] of Object.entries(phases)) add(clock, label, r.analysis.wallMs[key])
      for (const [kind, ms] of Object.entries(r.analysis.adjacentBusyMs)) add(blockers, kind, ms)
      for (const w of r.analysis.workers) {
        add(work, "Awaiting command", w.waitMs)
        add(work, "Startup / between commands", w.betweenMs)
        for (const [k, v] of Object.entries(w.actions)) add(work, k, v)
      }
      if (r.milestones.firstLabCommand != null && r.milestones.labDiscovered != null) {
        firstDelay += r.milestones.firstLabCommand - r.milestones.labDiscovered
        started++
      }
    }
    const count = selected.length
    el("summary").textContent = count
      ? `${count} runs · ${selected.filter((r) => r.status === "timeout").length} timeouts · mean elapsed ${seconds(sum(Object.values(clock)) / count)} s · discovery to first maze command ${started ? seconds(firstDelay / started) + " s" : "n/a"} (${started}/${count} observed)`
      : "No runs in this selection."
    breakdown(el("clock"), clock, count)
    breakdown(el("blockers"), Object.fromEntries(Object.entries(blockers).sort((a, b) => b[1] - a[1])), count)
    el("blockerSection").hidden = !Object.keys(blockers).length
    breakdown(el("work"), Object.fromEntries(Object.entries(work).sort((a, b) => b[1] - a[1])), count)
    const detail = el("detail")
    detail.hidden = selection === "all" || selection === "slow" || !count
    const body = el("workers")
    body.replaceChildren()
    if (!detail.hidden)
      for (const w of selected[0].analysis.workers) {
        const tasks = Object.entries(w.actions).sort((a, b) => b[1] - a[1])
        row(body, [
          `${w.host} (#${w.pid})`,
          seconds(w.liveMs),
          seconds(w.waitMs),
          seconds(w.betweenMs),
          tasks.map(([k, v]) => `${k}: ${seconds(v)} s`).join(" · ") || "—",
        ])
      }
  }
  select.onchange = draw
  return (results) => {
    runs = results.filter((r) => r.analysis).sort((a, b) => b.elapsedMs - a.elapsedMs || a.seed - b.seed)
    panel.hidden = !runs.length
    const prev = select.value
    select.replaceChildren(new Option("All measured runs", "all"), new Option("Slowest 10 solves", "slow"))
    for (const r of runs)
      select.add(new Option(`Seed ${r.seed} · ${seconds(r.elapsedMs)} s · ${r.status}`, String(r.seed)))
    if ([...select.options].some((o) => o.value === prev)) select.value = prev
    draw()
  }
}
