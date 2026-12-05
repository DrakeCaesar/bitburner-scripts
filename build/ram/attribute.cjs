/**
 * Answers "where is this script's RAM" — which module, and which source line, caused each charge.
 *
 * The total is never computed here; it comes from the game's calculator (./bundle.cjs). That walker
 * charges a name the **first** time its dependency graph reaches it, and `RamCalculation.entries`
 * says which names it charged, so attribution only has to find that first reference.
 *
 * The order matches the game's own precedence: it adds every reference in the entry module before it
 * parses an imported one, and within a module it walks the AST in source order. So a charge belongs
 * to the first occurrence by (breadth-first module index, line). Later occurrences are references
 * only — they add nothing to the bill — which is why a line either shows what it costs or points at
 * the line that does. Every charge is counted exactly once, so the numbers add up with no scaling.
 *
 * Import graph ownership: a module reached from several parents is charged to the first parent in
 * breadth-first order, so `modules[].subtree` values never overlap either.
 */
const acorn = require("acorn")
const walk = require("acorn-walk")

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
const objectPrototypeProperties = new Set(Object.getOwnPropertyNames(Object.prototype))

function decodeVlq(text) {
  const fields = []
  let value = 0
  let shift = 0
  for (const char of text) {
    const digit = B64.indexOf(char)
    if (digit === -1) throw new Error(`invalid source map character: ${char}`)
    value += (digit & 31) << shift
    if (digit & 32) {
      shift += 5
      continue
    }
    fields.push(value & 1 ? -(value >>> 1) : value >>> 1)
    value = 0
    shift = 0
  }
  return fields
}

/** generated line (0-based) -> original line (0-based), or null when the line has no mapping. */
function generatedToOriginal(map) {
  const table = []
  let sourceLine = 0
  for (const group of map.mappings.split(";")) {
    let mapped = null
    for (const segment of group.split(",")) {
      if (!segment) continue
      const fields = decodeVlq(segment)
      if (fields.length >= 4) {
        sourceLine += fields[2]
        if (mapped === null) mapped = sourceLine
      }
    }
    table.push(mapped)
  }
  return table
}

/** Nearest mapped line at or above `line` — transformed code leaves gaps (blank lines, types). */
function originalLine(table, line) {
  for (let index = line; index >= 0 && index > line - 40; index--) {
    if (table[index] != null) return table[index]
  }
  return line
}

function importSpecifiers(ast) {
  const specifiers = []
  walk.full(ast, (node) => {
    if (
      node.type === "ImportDeclaration" ||
      node.type === "ExportNamedDeclaration" ||
      node.type === "ExportAllDeclaration"
    ) {
      if (node.source) specifiers.push(node.source.value)
    } else if (node.type === "ImportExpression" && node.source?.type === "Literal") {
      specifiers.push(node.source.value)
    }
  })
  return specifiers
}

/** Every identifier in a module, keyed by name, as 0-based generated line numbers.
 *
 * Uses the game's visitor overrides: `RamCalculations.commonVisitors` re-walks
 * `MemberExpression.property`, because acorn-walk skips non-computed property names by default and
 * `ns.stock.getPrice` is exactly such a name. Without the same override every `ns.*` charge in the
 * game's breakdown would look unattributable.
 */
function identifiersByLine(code) {
  const ast = acorn.parse(code, { sourceType: "module", ecmaVersion: "latest", locations: true })
  const occurrences = new Map()
  const add = (name, line) => {
    if (!occurrences.has(name)) occurrences.set(name, [])
    occurrences.get(name).push(line)
  }

  const visitors = Object.assign({}, walk.base, {
    MemberExpression(node, state, walkDeeper) {
      if (node.object) walkDeeper(node.object, state)
      if (node.property) walkDeeper(node.property, state)
    },
    Identifier(node) {
      if (!objectPrototypeProperties.has(node.name)) add(node.name, node.loc.start.line - 1)
    },
  })
  walk.recursive(ast, undefined, visitors)

  return { occurrences, imports: importSpecifiers(ast) }
}

/**
 * @param {object} options
 * @param {Map<string, {code: string, map?: object}>} options.scripts  module name -> uploaded JS
 * @param {string} options.entry                                      module name of the entry script
 * @param {{type: string, name: string, cost: number}[]} options.entries  the game's breakdown
 * @param {number} options.total                                      the game's total for `entry`
 * @param {{resolveModuleSpecifier: Function}} options.core           path resolution from the bundle
 * @param {(filename: string) => string} options.pathOf               module name -> display path
 */
function analyze({ scripts, entry, entries, total, core, pathOf }) {
  // 1. Breadth-first walk of the import graph, remembering the first parent of each module.
  const visited = new Set([entry])
  const parentOf = new Map()
  const order = [entry]
  const modules = new Map()
  const sitesByName = new Map()

  const mapLine = (filename, generatedLine) => {
    const mapping = scripts.get(filename)?.map
    const table = mapping ? generatedToOriginal(mapping) : undefined
    return (table ? originalLine(table, generatedLine) : generatedLine) + 1
  }

  const visit = (filename) => {
    const script = scripts.get(filename)
    if (!script) return
    const { occurrences, imports } = identifiersByLine(script.code)
    const record = { filename, path: pathOf(filename), imports: [], names: [], self: 0, subtree: 0 }
    modules.set(filename, record)

    for (const [name, lines] of occurrences) {
      if (!sitesByName.has(name)) sitesByName.set(name, [])
      for (const line of lines) sitesByName.get(name).push({ filename, line })
    }
    for (const specifier of imports) {
      const resolved = core.resolveModuleSpecifier(specifier, filename, scripts)
      record.imports.push({ specifier, filename: resolved ?? null })
      if (resolved === undefined || visited.has(resolved)) continue
      visited.add(resolved)
      parentOf.set(resolved, filename)
      order.push(resolved)
    }
  }

  for (let index = 0; index < order.length; index++) visit(order[index])

  const depthOf = (filename) => {
    let depth = 0
    for (let parent = parentOf.get(filename); parent !== undefined; parent = parentOf.get(parent)) depth++
    return depth
  }

  // 2. Charge each name once, at its first occurrence; later occurrences become references.
  const charges = new Map()
  const nameCost = new Map()
  const references = []
  const unattributed = []
  let siteCount = 0

  const chargedName = (filename, name) => {
    const key = `${filename}\u0000${name}`
    if (!nameCost.has(key)) {
      const record = { filename, name, cost: 0, line: 0, references: 0 }
      nameCost.set(key, record)
      modules.get(filename).names.push(record)
    }
    return nameCost.get(key)
  }

  const moduleIndex = new Map(order.map((filename, index) => [filename, index]))
  for (const entryCost of entries) {
    if (entryCost.type === "misc") continue
    // `entries[].name` is the dotted path the walker matched (`stock.getPrice`).
    const name = entryCost.name.split(".").pop()
    const sites = sitesByName.get(name)
    if (!sites || sites.length === 0) {
      unattributed.push({ name: entryCost.name, cost: entryCost.cost })
      continue
    }
    siteCount += sites.length
    sites.sort((a, b) => moduleIndex.get(a.filename) - moduleIndex.get(b.filename) || a.line - b.line)
    const [first, ...later] = sites

    const line = mapLine(first.filename, first.line)
    const key = `${first.filename}\u0000${line}`
    if (!charges.has(key)) charges.set(key, { module: first.filename, line, cost: 0, names: new Set() })
    charges.get(key).cost += entryCost.cost
    charges.get(key).names.add(name)

    const record = chargedName(first.filename, name)
    record.cost += entryCost.cost
    record.line = line
    modules.get(first.filename).self += entryCost.cost

    for (const site of later) {
      record.references++
      references.push({
        module: site.filename,
        path: modules.get(site.filename)?.path ?? site.filename,
        line: mapLine(site.filename, site.line),
        name,
        cost: entryCost.cost,
        chargedPath: modules.get(first.filename)?.path ?? first.filename,
        chargedLine: line,
      })
    }
  }

  const lines = [...charges.values()]
    .map((charge) => ({
      module: charge.module,
      path: modules.get(charge.module)?.path ?? charge.module,
      line: charge.line,
      cost: charge.cost,
      names: [...charge.names].sort(),
    }))
    .sort((a, b) => b.cost - a.cost)

  references.sort((a, b) => b.cost - a.cost || a.path.localeCompare(b.path) || a.line - b.line)

  // 3. Subtree totals over the first-parent edges.
  for (const record of modules.values()) record.subtree = record.self
  for (let index = order.length - 1; index > 0; index--) {
    const filename = order[index]
    modules.get(parentOf.get(filename)).subtree += modules.get(filename).subtree
  }

  const fixedCost = entries
    .filter((entryCost) => entryCost.type === "misc" && entryCost.name !== "Max Ram Cap")
    .reduce((sum, entryCost) => sum + entryCost.cost, 0)
  const raw = [...modules.values()].reduce((sum, record) => sum + record.self, 0) + fixedCost
  const scale = raw > 0 ? total / raw : 1
  if (Math.abs(scale - 1) > 1e-9) {
    for (const line of lines) line.cost *= scale
    for (const reference of references) reference.cost *= scale
    for (const record of modules.values()) {
      record.self *= scale
      record.subtree *= scale
      for (const name of record.names) name.cost *= scale
    }
  }

  const moduleList = order.map((filename) => modules.get(filename))
  for (const record of moduleList) {
    record.names.sort((a, b) => b.cost - a.cost)
    record.depth = depthOf(record.filename)
    record.parent = parentOf.get(record.filename) ?? null
    // An import line shows what that import brings in; a module reached from two places is only
    // priced under the first of them, so the numbers add up.
    record.imports = record.imports.map((imported) => ({
      specifier: imported.specifier,
      module: imported.filename,
      cost:
        imported.filename && parentOf.get(imported.filename) === record.filename
          ? modules.get(imported.filename).subtree
          : 0,
      shared: imported.filename ? parentOf.get(imported.filename) !== record.filename : false,
    }))
  }
  moduleList.sort((a, b) => a.depth - b.depth || b.subtree - a.subtree)

  return {
    entry,
    total,
    baseCost: fixedCost * scale,
    scale,
    lines,
    references,
    modules: moduleList,
    unattributed,
    siteCount,
  }
}

module.exports = { analyze, decodeVlq, generatedToOriginal, identifiersByLine }
