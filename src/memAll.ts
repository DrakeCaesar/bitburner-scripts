import { NS } from "@ns"

/**
 * RAM of every runnable script on home, one line each, with the DOM charge called out in its own
 * column.
 *
 * The game charges 25 GB for a bare `document` identifier and 25 GB for a bare `window` one, once
 * per script, for the first occurrence anywhere in its module graph (see libraries/domAccess.ts).
 * The terminal's `mem` shows that per script but only one script at a time, and pasting several
 * `mem` lines into the terminal collapses them into a single command. This walks the same module
 * graph the game walks — `ns.read` on each file, `from "..."` specifiers resolved the way the
 * loader resolves them — and prints a `dom` column beside the total, so one run answers "which
 * scripts still pay it".
 *
 * The scan is a text match on each module with comments and string literals removed, which is what
 * the game's identifier walk amounts to. It cannot see names a bundler would introduce, so for a
 * single script `mem <script>` remains the authority.
 *
 * `run memAll.js` checks every top-level script; `run memAll.js stockTrader batch` checks just
 * those. Arguments may omit the extension.
 */

function isScriptName(file: string): boolean {
  return /\.(js|jsx|ts|tsx)$/.test(file)
}

function dirName(path: string): string {
  const at = path.lastIndexOf("/")
  return at < 0 ? "" : path.slice(0, at)
}

function normalizePath(path: string): string {
  const parts: string[] = []
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue
    if (part === "..") parts.pop()
    else parts.push(part)
  }
  return parts.join("/")
}

/** Comments and string literals removed, so only real code is matched. */
function codeOnly(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:"'])\/\/[^\n]*/g, "$1 ")
    .replace(/"(?:[^"\\]|\\.)*"/g, '""')
    .replace(/'(?:[^'\\]|\\.)*'/g, "''")
    .replace(/`(?:[^`\\]|\\.)*`/g, "``")
}

/**
 * The identifiers the game charges for, built from halves on purpose: this file is scanned by the
 * same rule, and a literal here would make `memAll.js` report itself as paying 50 GB.
 */
const DOM_CHARGE = { doc: "doc" + "ument", win: "win" + "dow" } as const

function namesChargedIdentifier(code: string, name: string): boolean {
  // Dots on either side must still match: the game's walker counts `document.title` and
  // `obj.document` too, only a longer identifier (`documented`, `myDocument`) escaping it.
  return new RegExp(`(?<![\\w$])${name}(?![\\w$])`).test(code)
}

interface ModuleUse {
  usesDoc: boolean
  usesWin: boolean
  imports: string[]
}

/** One scan per module, reused by every script that imports it. */
const moduleCache = new Map<string, ModuleUse>()

function scanModule(ns: NS, path: string): ModuleUse {
  const cached = moduleCache.get(path)
  if (cached) return cached
  const source = ns.read(path)
  const code = codeOnly(source)
  const imports: string[] = []
  for (const match of source.matchAll(/from\s+"([^"]+)"/g)) imports.push(match[1])
  for (const match of source.matchAll(/^\s*import\s+"([^"]+)"/gm)) imports.push(match[1])
  const use: ModuleUse = {
    usesDoc: namesChargedIdentifier(code, DOM_CHARGE.doc),
    usesWin: namesChargedIdentifier(code, DOM_CHARGE.win),
    imports,
  }
  moduleCache.set(path, use)
  return use
}

/** Resolve an import specifier to a file on home, or null when it is not a local module. */
function resolveModule(ns: NS, importer: string, specifier: string): string | null {
  if (!specifier.startsWith(".") && !specifier.startsWith("/")) {
    // The game also accepts a path relative to the root, e.g. "libraries/x.js".
    const bare = normalizePath(specifier)
    return ns.fileExists(bare, "home") ? bare : null
  }
  const joined = specifier.startsWith("/")
    ? normalizePath(specifier)
    : normalizePath(`${dirName(importer)}/${specifier}`)
  if (ns.fileExists(joined, "home")) return joined
  const withExtension = `${joined}.js`
  return ns.fileExists(withExtension, "home") ? withExtension : null
}

/** Does this script's whole module graph name `document` or `window`? */
function domUse(ns: NS, entry: string): { usesDoc: boolean; usesWin: boolean } {
  const seen = new Set<string>()
  const queue = [entry]
  let usesDoc = false
  let usesWin = false
  while (queue.length > 0) {
    const path = queue.pop() as string
    if (seen.has(path)) continue
    seen.add(path)
    const use = scanModule(ns, path)
    usesDoc ||= use.usesDoc
    usesWin ||= use.usesWin
    if (usesDoc && usesWin) break
    for (const specifier of use.imports) {
      const next = resolveModule(ns, path, specifier)
      if (next && !seen.has(next)) queue.push(next)
    }
  }
  return { usesDoc, usesWin }
}

export function main(ns: NS, ...args: string[]): void {
  const requested = args.map((arg) => String(arg)).filter((arg) => arg.length > 0)
  const all = ns
    .ls("home")
    .filter((file) => !file.includes("/") && isScriptName(file))
    .sort()
  const targets = requested.length > 0 ? requested.map((name) => (name.includes(".") ? name : `${name}.js`)) : all

  const rows = targets.map((file) => {
    try {
      return { file, ram: ns.getScriptRam(file, "home"), ...domUse(ns, file) }
    } catch {
      // Not a script name at all (a mistyped argument, or a file that is not code).
      return { file, ram: 0, usesDoc: false, usesWin: false }
    }
  })
  const missing = rows.filter((row) => row.ram <= 0)
  const present = rows.filter((row) => row.ram > 0).sort((a, b) => b.ram - a.ram)

  const label = (row: (typeof present)[number]): string =>
    row.usesDoc && row.usesWin ? "document+window" : row.usesDoc ? "document" : row.usesWin ? "window" : "-"
  const nameWidth = Math.max(...present.map((row) => row.file.length), 6)
  const ramWidth = Math.max(...present.map((row) => ns.format.ram(row.ram).length), 3)
  const domWidth = Math.max(...present.map((row) => label(row).length), 3)

  ns.tprint(
    `RAM of ${present.length} script${present.length === 1 ? "" : "s"} on home (1 thread)\n` +
      `${"script".padEnd(nameWidth)}  ${"ram".padStart(ramWidth)}  dom`
  )
  for (const row of present) {
    ns.tprint(
      `${row.file.padEnd(nameWidth)}  ${ns.format.ram(row.ram).padStart(ramWidth)}  ${label(row).padEnd(domWidth)}`
    )
  }

  const paying = present.filter((row) => row.usesDoc || row.usesWin)
  const total = present.reduce((sum, row) => sum + row.ram, 0)
  ns.tprint(`${paying.length} of ${present.length} still pay the DOM charge; total ${ns.format.ram(total)}`)
  for (const row of missing) ns.tprint(`not found on home: ${row.file}`)
}
