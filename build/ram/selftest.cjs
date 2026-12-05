/**
 * Regression checks for the RAM core and the attribution. Run with `pnpm ram:selftest`.
 *
 * These are invariants, not golden numbers: they hold whatever the scripts currently cost, so they
 * keep working as the repo changes. The two places a number is pinned are the DOM rule and the SF4
 * multiplier, both of which are game behaviour rather than project state.
 */
const assert = require("node:assert")
const fs = require("node:fs")
const { bundleRamCore, OUT: CORE } = require("./bundle.cjs")
const { buildServer } = require("./scripts.cjs")
const { analyze: analyzeAll } = require("./cli.cjs")

async function main() {
  if (!fs.existsSync(CORE)) await bundleRamCore()

  const scripts = buildServer()
  const core = require("./core.cjs")
  assert.equal(typeof core.calculateRamUsage, "function", "bundle exports calculateRamUsage")

  console.log(`bundle: bitburner-src@${core.GAME_COMMIT}${core.GAME_DIRTY ? "+dirty" : ""}, ${scripts.size} modules`)

  // 1. Every module parses and is priced, and the breakdown adds up to the total. A script over the
  //    1024 GB ceiling reports the ceiling, and its entries legitimately exceed it.
  const all = analyzeAll(scripts, { all: true })
  const problems = []
  for (const row of all.results) {
    if (row.error !== undefined) {
      problems.push(`${row.filename}: ${row.error}`)
      continue
    }
    const entries = row.breakdown.entries
    const capped = entries.some((entry) => entry.name === "Max Ram Cap")
    const sum = entries.filter((entry) => entry.name !== "Max Ram Cap").reduce((total, entry) => total + entry.cost, 0)
    if (capped) {
      if (row.cost !== core.RamCostConstants.Max) problems.push(`${row.filename}: capped but cost ${row.cost}`)
      if (sum <= core.RamCostConstants.Max) problems.push(`${row.filename}: capped but entries only ${sum.toFixed(2)}`)
    } else if (Math.abs(sum - row.cost) > 0.03) {
      problems.push(`${row.filename}: entries ${sum.toFixed(2)} != ${row.cost}`)
    }
  }
  assert.deepEqual(problems, [], "every module must price and its breakdown must sum to the total")
  console.log(`ok  ${scripts.size} modules priced, breakdown sums to the total`)

  // 2. No module pays the DOM charge. This is the rule in docs/AGENTS.md; a regression here costs
  //    25 GB per name in every script that imports the module.
  const domScripts = all.results.filter((row) => (row.breakdown.entries ?? []).some((e) => e.type === "dom"))
  assert.deepEqual(
    domScripts.map((row) => row.filename),
    [],
    "no module may reference `document` or `window` (25 GB each)"
  )
  console.log("ok  no module pays the 25 GB DOM charge")

  // 3. Attribution: the tree adds up, each module appears once, and nothing is left unplaced.
  //    Also: an import statement is not a use. The game's walker never descends into
  //    `ImportDeclaration`, and acorn-walk ignores import specifiers, so a binding can never own a
  //    charge — the first real use does.
  const { identifiersByLine } = require("./attribute.cjs")
  const probe = identifiersByLine('import { getPrice } from "./market.js"\nconst p = ns.getPrice("A")\n')
  assert.deepEqual(probe.occurrences.get("getPrice"), [1], "only the call site is a use, not the import binding")
  console.log("ok  import statements never count as a use")

  let checked = 0
  for (const row of all.results) {
    if (row.error !== undefined) continue
    const result = core.calculateRamUsage(scripts.get(row.filename).code, row.filename, "home", scripts)
    const attribution = require("./attribute.cjs").analyze({
      scripts,
      entry: row.filename,
      entries: result.entries,
      total: result.cost,
      core,
      pathOf: (filename) => filename,
    })
    const names = attribution.modules.map((module) => module.filename)
    assert.equal(new Set(names).size, names.length, `${row.filename}: module visited twice`)

    const entryModule = attribution.modules.find((module) => module.filename === row.filename)
    const children = attribution.modules.filter((module) => module.depth === 1 && module.subtree > 0)
    const tree = entryModule.self + attribution.baseCost + children.reduce((sum, child) => sum + child.subtree, 0)
    assert.ok(
      Math.abs(tree - row.cost) <= 0.03,
      `${row.filename}: tree ${tree.toFixed(2)} != total ${row.cost.toFixed(2)}`
    )
    const lineSum = attribution.lines.reduce((sum, line) => sum + line.cost, 0)
    assert.ok(
      Math.abs(lineSum + attribution.baseCost - row.cost) <= 0.03,
      `${row.filename}: lines ${(lineSum + attribution.baseCost).toFixed(2)} != ${row.cost.toFixed(2)}`
    )
    // A reference carries no cost of its own; it must point at a charge that exists.
    for (const reference of attribution.references) {
      const charge = attribution.lines.find(
        (line) => line.path === reference.chargedPath && line.line === reference.chargedLine
      )
      assert.ok(charge, `${row.filename}: ${reference.name} at ${reference.path}:${reference.line} points nowhere`)
      assert.ok(
        charge.names.includes(reference.name),
        `${row.filename}: ${reference.name} at ${reference.path}:${reference.line} points at a line charging something else`
      )
    }
    assert.deepEqual(
      attribution.unattributed.map((entry) => entry.name),
      [],
      `${row.filename}: unattributed charges`
    )
    checked++
  }
  console.log(`ok  attribution adds up for ${checked} modules`)

  // 4. SF4/BN is the only environmental input: the surcharge must not be silently ignored.
  const sample = all.results.find((row) => row.breakdown.entries.some((e) => e.name.startsWith("singularity.")))
  if (sample) {
    const at = (sf4) => {
      process.env.RAM_SF4 = String(sf4)
      for (const key of Object.keys(require.cache)) if (key === require.resolve("./core.cjs")) delete require.cache[key]
      const fresh = require("./core.cjs")
      return fresh.calculateRamUsage(scripts.get(sample.filename).code, sample.filename, "home", scripts).cost
    }
    const cheap = at(3)
    const dear = at(0)
    assert.ok(dear > cheap, `SF4 0 (${dear.toFixed(2)}) must cost more than SF4 3 (${cheap.toFixed(2)})`)
    console.log(
      `ok  SF4 surcharge: ${sample.filename} ${cheap.toFixed(2)} GB at SF4 3 vs ${dear.toFixed(2)} GB at SF4 0`
    )
  }

  console.log("\nall RAM checks passed")
}

main().catch((error) => {
  console.error(`\nFAILED: ${error.message}`)
  process.exitCode = 1
})
