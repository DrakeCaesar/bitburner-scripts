export function trackDeadlines() {
  const extended = new Map()
  let timeouts = 0
  return {
    observe(id, commandType, event, at) {
      if (event === "dispatched" || event === "worker_deadline") return
      if (event === "timed_out") timeouts++
      let track = extended.get(id)
      if (event === "extended") {
        if (!track) {
          track = { commandType, firstAt: at, extensions: 0, outcome: "pending" }
          extended.set(id, track)
        }
        track.extensions++
      } else if (track) {
        track.outcome = event
        track.endAt = at
      }
    },
    snapshot(now) {
      return {
        timeouts,
        commands: Array.from(extended, ([id, t]) => ({
          id,
          commandType: t.commandType,
          extensions: t.extensions,
          outcome: t.outcome,
          afterExtensionMs: (t.endAt ?? now) - t.firstAt,
        })),
      }
    },
  }
}
