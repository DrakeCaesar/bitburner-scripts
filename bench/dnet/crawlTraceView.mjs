import { journalKeys, readJournal } from "./crawlTraceStore.mjs"

export function setupJournal(panel) {
  const el = (k) => panel.querySelector(`[data-trace="${k}"]`)
  const picker = el("run"),
    filter = el("filter"),
    search = el("search"),
    output = el("events"),
    size = 40
  let journal,
    page = 0,
    generation = 0
  function draw() {
    output.replaceChildren()
    const query = search.value.toLowerCase().trim()
    const rows = []
    journal?.events.forEach((e, i) => {
      if (filter.value && e.event !== filter.value) return
      if (
        query &&
        ![
          e.host,
          e.id,
          e.recipient,
          e.target,
          e.command,
          e.payload?.target,
          e.payload?.workerHost,
          ...(e.ids ?? []),
        ].some((v) => v?.toLowerCase().includes(query))
      )
        return
      rows.push(i)
    })
    page = Math.max(0, Math.min(page, Math.ceil(rows.length / size) - 1))
    el("position").textContent = rows.length
      ? `${page * size + 1}–${Math.min((page + 1) * size, rows.length)} of ${rows.length} events`
      : "No matching events"
    el("prev").disabled = !page
    el("next").disabled = (page + 1) * size >= rows.length
    for (const i of rows.slice(page * size, (page + 1) * size)) {
      const e = journal.events[i],
        div = document.createElement("div"),
        detail = document.createElement("details"),
        summary = document.createElement("summary")
      summary.textContent = `#${i + 1} · ${(e.ms / 1000).toFixed(3)} s · ${e.event} · ${e.host ?? ""} ${e.command ?? e.payload?.type ?? ""}`
      const pre = document.createElement("pre")
      detail.ontoggle = () => {
        if (detail.open) pre.textContent = JSON.stringify(e, null, 2)
      }
      detail.append(summary, pre)
      div.append(detail)
      if (filter.value || query) {
        const btn = document.createElement("button")
        btn.textContent = "Show in timeline"
        btn.onclick = () => {
          filter.value = search.value = ""
          page = Math.floor(i / size)
          draw()
          output.children[i % size].querySelector("details").open = true
        }
        div.append(btn)
      }
      output.append(div)
    }
  }
  picker.onchange = async () => {
    const gen = ++generation
    journal = undefined
    page = 0
    search.value = ""
    filter.replaceChildren(new Option("All events", ""))
    draw()
    if (!picker.value) {
      el("meta").textContent = ""
      return
    }
    el("meta").textContent = "Loading…"
    try {
      const record = await readJournal(JSON.parse(picker.value))
      if (gen !== generation) return
      journal = record
      for (const type of [...new Set(record.events.map((e) => e.event))].sort()) filter.add(new Option(type, type))
      const m = record.metadata
      el("meta").textContent =
        `Seed ${m.seed} · ${m.policy ?? "legacy (unlabeled)"} · ${m.scenario} · ${m.mazePriority ?? "standard"} maze · ${m.targetRule ?? "depth"} · fallback ${m.fallbackDelayMs == null ? "off" : `${m.fallbackDelayMs / 1000} s`} · game ${m.revision} · charisma ${m.startingCharisma} · ${m.status} · ${record.events.length} events${m.message ? `: ${m.message}` : ""}`
      draw()
    } catch (error) {
      if (gen === generation) el("meta").textContent = `Cannot load trace: ${error}`
    }
  }
  filter.onchange = search.oninput = () => {
    page = 0
    draw()
  }
  el("prev").onclick = () => {
    page--
    draw()
  }
  el("next").onclick = () => {
    page++
    draw()
  }
  async function refresh() {
    try {
      const keys = await journalKeys(),
        prev = picker.value
      picker.replaceChildren(new Option("Choose a recorded seed", ""))
      const time = (key) => Number.parseInt(key[0], 10)
      for (const key of keys.sort(
        (a, b) => time(b) - time(a) || a[1] - b[1] || String(a[2]).localeCompare(String(b[2]))
      ))
        picker.add(
          new Option(
            `${new Date(time(key)).toLocaleString()} · seed ${key[1]} · ${key[2] ?? "legacy"}`,
            JSON.stringify(key)
          )
        )
      picker.value = prev
      el("count").textContent = `${keys.length} runs in this browser`
    } catch (error) {
      el("count").textContent = `Cannot list stored traces: ${error}`
    }
  }
  el("refresh").onclick = refresh
  draw()
  refresh()
  return refresh
}
