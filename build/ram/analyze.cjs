/**
 * The shared analysis layer: price every script with the game's calculator, and (when asked) break
 * a script down into modules and lines. Used by `cli.cjs` and by the VS Code extension, so there is
 * exactly one implementation of both numbers.
 */
const { collectImports, sourcePath } = require("./scripts.cjs")

const roundToTwo = (n) => Math.round((n + Number.EPSILON) * 100) / 100

/** Same rule as the game's `SF4Cost`: BN4 or SF4 >= 2 -> 1x, SF4 1 -> 4x, otherwise 16x. */
function singularityMultiplier(bitNode, sf4) {
  if (bitNode === 4 || sf4 >= 2) return 1
  return sf4 === 1 ? 4 : 16
}

/** Scripts nothing else imports — the ones you would actually `run`. */
function entryPoints(scripts, core) {
  const imported = new Set()
  for (const script of scripts.values()) {
    for (const specifier of collectImports(script.code)) {
      const resolved = core.resolveModuleSpecifier(specifier, script.filename, scripts)
      if (resolved !== undefined) imported.add(resolved)
    }
  }
  return new Set([...scripts.keys()].filter((filename) => !imported.has(filename)))
}

/**
 * Every module `entry` reads, itself included: the same walk the breakdown does, but without
 * pricing anything. Used to tell whether a cached price is still valid after a file changed.
 *
 * @returns {Set<string>} module names
 */
function subtreeModules(scripts, core, entry) {
  const seen = new Set([entry])
  const queue = [entry]
  while (queue.length > 0) {
    const script = scripts.get(queue.pop())
    if (!script) continue
    for (const specifier of collectImports(script.code)) {
      const resolved = core.resolveModuleSpecifier(specifier, script.filename, scripts)
      if (resolved === undefined || seen.has(resolved)) continue
      seen.add(resolved)
      queue.push(resolved)
    }
  }
  return seen
}

/**
 * Price `scripts` (a module-name -> uploaded-JS map).
 *
 * @param {object} options
 * @param {boolean} [options.breakdown]     attribute each script to modules and lines (slower)
 * @param {boolean} [options.all]           include libraries, not just entry scripts
 * @param {string}  [options.filter]        only module names containing this substring
 * @param {string[]} [options.only]         only these exact module names
 * @param {(name: string) => string} [options.pathOf]  module name -> display path
 */
function analyzeScripts(scripts, options = {}) {
  const core = options.core ?? require("./core.cjs")
  const pathOf =
    options.pathOf ?? ((filename) => (scripts.has(filename) ? sourcePath(scripts.get(filename)) : filename))
  const only = options.only ? new Set(options.only) : undefined
  const entries = options.all || options.filter || only ? undefined : entryPoints(scripts, core)
  const selected = [...scripts.values()].filter(
    (script) =>
      (!entries || entries.has(script.filename)) &&
      (!options.filter || script.filename.includes(options.filter)) &&
      (!only || only.has(script.filename))
  )

  const results = selected.map((script) => {
    const result = core.calculateRamUsage(script.code, script.filename, "home", scripts)
    if (result.errorCode !== undefined) {
      return {
        filename: script.filename,
        path: pathOf(script.filename),
        error: result.errorMessage ?? `error ${result.errorCode}`,
      }
    }
    const entriesByCost = result.entries
      .map((entry) => ({ type: entry.type, name: entry.name, cost: roundToTwo(entry.cost) }))
      .sort((a, b) => b.cost - a.cost)
    const report = {
      filename: script.filename,
      path: pathOf(script.filename),
      cost: roundToTwo(result.cost),
      capped: result.entries.some((entry) => entry.name === "Max Ram Cap"),
    }
    report.breakdown = options.breakdown
      ? require("./attribute.cjs").analyze({
          scripts,
          entry: script.filename,
          entries: result.entries,
          total: result.cost,
          core,
          pathOf,
        })
      : { entries: entriesByCost }
    return report
  })

  return {
    game: { commit: core.GAME_COMMIT, dirty: core.GAME_DIRTY },
    config: {
      bitNode: options.bitNode ?? 1,
      sf4: options.sf4 ?? 3,
      singularityMultiplier: singularityMultiplier(options.bitNode ?? 1, options.sf4 ?? 3),
      entryScriptsOnly: entries !== undefined,
    },
    baseCost: core.RamCostConstants.Base,
    results,
  }
}

module.exports = { analyzeScripts, entryPoints, singularityMultiplier, subtreeModules }
