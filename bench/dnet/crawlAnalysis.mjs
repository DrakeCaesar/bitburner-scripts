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
    const migration = selected.map((r) => r.analysis.migration).filter(Boolean)
    if (migration.length) {
      const total = (key) => sum(migration.map((m) => m[key]))
      const { scenario, targetRule = "depth", fallbackDelayMs } = selected[0]
      el("migration").textContent =
        `Migration (${scenario}, ${targetRule}, fallback ${fallbackDelayMs == null ? "off" : `${fallbackDelayMs / 1000} s`}): ${total("contributions")} contributions · ${total("moves")} moves · ${total("assistedMoves")} assisted moves · highest peak charge ${(100 * migration.reduce((max, m) => Math.max(max, m.peakCharge), 0)).toFixed(1)}% across ${migration.length} measured runs.`
    } else el("migration").textContent = ""
    const models = new Map()
    for (const run of selected)
      for (const [model, stats] of Object.entries(run.analysis.authOverlap)) {
        const totals = models.get(model) ?? { commands: 0, withOverlap: 0, overlapMs: 0, activeMs: 0 }
        for (const key of Object.keys(totals)) totals[key] += stats[key]
        models.set(model, totals)
      }
    const overlapBody = el("authOverlap")
    overlapBody.replaceChildren()
    const overlapRow = (model, s) =>
      row(overlapBody, [
        model,
        s.commands,
        s.withOverlap,
        seconds(s.activeMs),
        seconds(s.overlapMs),
        s.activeMs ? `${((100 * s.overlapMs) / s.activeMs).toFixed(1)}%` : "—",
      ])
    if (models.size) {
      const all = [...models.values()]
      overlapRow("All models", Object.fromEntries(Object.keys(all[0]).map((k) => [k, sum(all.map((s) => s[k]))])))
      for (const [model, stats] of [...models].sort((a, b) => b[1].overlapMs - a[1].overlapMs)) overlapRow(model, stats)
    }
    const sync = selected.map((r) => r.analysis.sync).filter(Boolean)
    const observations = sum(sync.map((s) => s.availabilityCount))
    el("sync").textContent = sync.length
      ? `${sum(sync.map((s) => s.staleReads))} stale reads · ${sum(sync.map((s) => s.staleReplies))} stale replies · mean availability delay ${observations ? (sum(sync.map((s) => s.availabilityMs)) / observations).toFixed(2) + " ms" : "n/a"} (${observations} observations)`
      : ""
    const extended = selected.flatMap((r) => r.analysis.deadlines.commands)
    const extensionCount = sum(extended.map((c) => c.extensions))
    const runsWithExtension = selected.filter((r) => r.analysis.deadlines.commands.length).length
    const hardTimeouts = sum(selected.map((r) => r.analysis.deadlines.timeouts))
    const timeouts = new Map()
    for (const r of selected)
      for (const t of r.analysis.timeoutRecords) {
        const k = t.commandType === "realloc" ? `realloc ${t.command.split(":").at(-1)}` : t.commandType
        const s = timeouts.get(k) ?? { n: 0, seeds: new Set(), estimated: 0, live: 0, ms: 0 }
        s.n++
        s.seeds.add(r.seed)
        s.estimated += Number(t.workerEstimate)
        s.live += Number(t.workerLive)
        s.ms += t.ms - t.dispatchMs
        timeouts.set(k, s)
      }
    const tr = el("timeoutRows")
    tr.replaceChildren()
    for (const [k, s] of [...timeouts].sort((a, b) => b[1].n - a[1].n))
      row(tr, [k, s.n, s.seeds.size, s.estimated, s.live, seconds(s.ms / s.n)])
    el("timeoutTable").hidden = !timeouts.size
    el("deadlineSummary").textContent =
      `${extensionCount} extensions on ${extended.length} distinct commands in ${runsWithExtension}/${count} measured runs. ${hardTimeouts} command timeouts (with or without an extension). Worker-time is observed from first extension to resolution or observation cutoff, not the time granted.`
    const bodyDeadlines = el("deadlines")
    bodyDeadlines.replaceChildren()
    for (const kind of [...new Set(extended.map((c) => c.commandType))].sort()) {
      const cmds = extended.filter((c) => c.commandType === kind)
      row(bodyDeadlines, [
        kind,
        cmds.length,
        sum(cmds.map((c) => c.extensions)),
        cmds.reduce((max, c) => Math.max(max, c.extensions), 0),
        ...["completed", "abandoned", "timed_out", "pending"].map((s) => cmds.filter((c) => c.outcome === s).length),
        seconds(sum(cmds.map((c) => c.afterExtensionMs))),
      ])
    }
    el("deadlineTable").hidden = !extended.length
    let exhausted = 0,
      affected = 0,
      failed = 0,
      overdue = 0
    const reasons = new Map()
    for (const r of selected) {
      const failures = r.analysis.solverFailures
      const n = failures.filter((f) => f.reason === "solver exhausted").length
      exhausted += n
      if (n) affected++
      failed += failures.length
      overdue += r.analysis.overdueRetryWait
      for (const f of failures) {
        const key = JSON.stringify([f.solverId, f.reason])
        reasons.set(key, (reasons.get(key) ?? 0) + 1)
      }
    }
    el("exhausted").textContent =
      `${exhausted} sessions ran out of guesses in ${affected}/${count} measured runs. ${failed - exhausted} sessions ended for other failure reasons. ${overdue} targets still in retry wait past their deadline at the last coordinator observation (summed across selected runs).`
    const failuresBody = el("failures")
    failuresBody.replaceChildren()
    for (const [key, n] of [...reasons].sort((a, b) => b[1] - a[1])) row(failuresBody, [...JSON.parse(key), n])
    el("failureTable").hidden = !reasons.size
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
