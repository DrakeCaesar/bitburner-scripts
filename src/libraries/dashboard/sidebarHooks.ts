import { NS } from "@ns"

import { domDocument } from "../domAccess.js"

/**
 * The Overview panel's extra rows, rendered by CSS so they are never missing.
 *
 * `ui/React/CharacterOverview.tsx` owns the `overview-extra-hook-0` / `-1` placeholders and rebuilds
 * them every 600 ms, and again whenever the panel is collapsed and reopened or the tab comes back
 * from the background. Writing text into them from a script therefore always has a window where the
 * element exists but is empty — the length of that window is however long it takes us to notice,
 * which is a frame at best and a second at worst. There is no way to win that race from JavaScript
 * running in a separate task.
 *
 * So the text is not written into the element at all. Instead:
 *
 * - one `<style>` rule paints it as the placeholder's `::after` content:
 *   `#overview-extra-hook-0::after { content: var(--overview-hook-left) }`;
 * - the two custom properties live on `document.documentElement`, which React never re-creates.
 *
 * A re-created placeholder picks the rule up by id and paints our text in the same frame it is
 * inserted — there is no window to be slow in, because the browser resolves the content as part of
 * the paint, not after it. Updating the numbers is then only a matter of setting two properties.
 *
 * `CSS.supports("content", "var(--x)")` is true in every browser Bitburner runs in today; if it ever
 * is not, the module falls back to writing the text into the elements directly (with a
 * MutationObserver and tab-visibility listeners to repair the gaps), which is slower but works.
 */
const HOOK_IDS = ["overview-extra-hook-0", "overview-extra-hook-1"] as const
const STYLE_ID = "overview-extra-hook-style"
const LEFT_VAR = "--overview-hook-left"
const RIGHT_VAR = "--overview-hook-right"

export interface SidebarHookContent {
  /** One row per line in the left column, e.g. `["Kar", "Exp", "Mon"]`. */
  headers: string[]
  /** The matching right column, same length. */
  values: string[]
}

export interface SidebarHooksHandle {
  /** Re-read the values and publish them if they changed. */
  pump: () => void
  /** Remove the style rule and the listeners. Call from `ns.atExit` so a restart does not stack them. */
  dispose: () => void
}

/** A CSS string literal, with newlines as `\A` so `pre-wrap` renders them as line breaks. */
export function cssString(text: string): string {
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, "\\A ")}"`
}

function supportsContentVar(): boolean {
  try {
    const api = (globalThis as { CSS?: { supports?: (property: string, value: string) => boolean } }).CSS
    return api?.supports?.("content", `var(${LEFT_VAR})`) ?? false
  } catch {
    return false
  }
}

export function createSidebarHooks(ns: NS, read: () => SidebarHookContent): SidebarHooksHandle {
  const doc = domDocument()
  // The game's window object, without naming it: `window` is a 25 GB identifier (see domAccess.ts).
  const view = doc.defaultView
  const root = doc.documentElement
  let last: { left: string; right: string } | null = null
  let disposed = false

  // ---- CSS path -------------------------------------------------------------------------------
  const cssMode = supportsContentVar()
  let style: HTMLElement | null = null

  const publishCss = (left: string, right: string): void => {
    root.style.setProperty(LEFT_VAR, cssString(left))
    root.style.setProperty(RIGHT_VAR, cssString(right))
  }

  function installStyle(): void {
    const existing = doc.getElementById(STYLE_ID)
    if (existing) {
      style = existing
      return
    }
    style = doc.createElement("style")
    style.id = STYLE_ID
    style.textContent =
      `#${HOOK_IDS[0]}::after{content:var(${LEFT_VAR},"");white-space:pre-wrap}` +
      `#${HOOK_IDS[1]}::after{content:var(${RIGHT_VAR},"");white-space:pre-wrap}`
    ;(doc.head ?? doc.body)?.appendChild(style)
  }

  // ---- direct-write fallback (browsers without `content: var(...)`) ----------------------------
  let observer: MutationObserver | null = null
  let observedRoot: Element | null = null
  let writing = false
  const styled = new WeakSet<HTMLElement>()

  function placeholders(): { left: HTMLElement; right: HTMLElement } | null {
    const left = doc.getElementById(HOOK_IDS[0])
    const right = doc.getElementById(HOOK_IDS[1])
    return left && right ? { left, right } : null
  }

  function follow(anchor: HTMLElement): void {
    const panelRoot =
      (anchor.closest(".react-draggable") as Element | null) ??
      (anchor.closest("tr") as Element | null) ??
      anchor.parentElement
    if (!panelRoot || panelRoot === observedRoot) return
    observer?.disconnect()
    observedRoot = panelRoot
    observer = new MutationObserver(() => applyText(false))
    observer.observe(panelRoot, { childList: true, subtree: true, characterData: true })
  }

  function applyText(refresh: boolean): void {
    if (writing || !last) return
    const nodes = placeholders()
    if (!nodes) return
    follow(nodes.left)
    if (refresh) {
      const content = read()
      last = { left: content.headers.join("\n"), right: content.values.join("\n") }
    }
    writing = true
    try {
      if (nodes.left.textContent !== last.left) nodes.left.textContent = last.left
      if (nodes.right.textContent !== last.right) nodes.right.textContent = last.right
      for (const hook of [nodes.left, nodes.right]) {
        if (styled.has(hook)) continue
        hook.style.whiteSpace = "pre-wrap"
        styled.add(hook)
      }
    } finally {
      writing = false
    }
  }

  function onReturn(): void {
    if (doc.visibilityState === "hidden") return
    applyText(false)
  }

  if (!cssMode) {
    doc.addEventListener("visibilitychange", onReturn)
    view?.addEventListener("focus", onReturn)
  } else {
    installStyle()
  }

  return {
    pump: () => {
      if (disposed) return
      try {
        const content = read()
        const left = content.headers.join("\n")
        const right = content.values.join("\n")
        // Unchanged: in CSS mode the rule already paints these values; in the fallback the
        // observer and the tab listeners own the repair, so there is nothing to do either way.
        if (last && last.left === left && last.right === right) return
        last = { left, right }
        if (cssMode) publishCss(left, right)
        else applyText(false)
      } catch (error) {
        // The panel is game UI: never let a re-render race take the script down.
        ns.print(`sidebar hooks: ${String(error)}`)
      }
    },
    dispose: () => {
      disposed = true
      observer?.disconnect()
      observer = null
      observedRoot = null
      if (!cssMode) {
        doc.removeEventListener("visibilitychange", onReturn)
        view?.removeEventListener("focus", onReturn)
        return
      }
      root.style.removeProperty(LEFT_VAR)
      root.style.removeProperty(RIGHT_VAR)
      style?.remove()
      style = null
    },
  }
}
