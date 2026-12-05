/**
 * Reports the RAM the *game* charges for the scripts in `src/`.
 *
 *   node build/ram/cli.cjs                      # every entry script, sorted by RAM
 *   node build/ram/cli.cjs stockTrader          # one script: which modules cost what
 *   node build/ram/cli.cjs stockTrader --lines  # the same, attributed to source lines
 *   node build/ram/cli.cjs --json               # machine-readable
 *   node build/ram/cli.cjs --sf4 0 --bn 1       # early-game costs (Singularity at 16x)
 *
 * The number comes from the bundled bitburner-src calculator (see ./bundle.cjs), fed the same
 * per-module JavaScript that viteburner uploads. Nothing here re-implements the walk.
 */
const fs = require("node:fs")
const { bundleRamCore, OUT: CORE } = require("./bundle.cjs")
const { buildServer } = require("./scripts.cjs")
const { analyzeScripts } = require("./analyze.cjs")

const USAGE = `usage: node build/ram/cli.cjs [nameFilter] [--lines] [--json] [--sf4 N] [--bn N] [--all]

  nameFilter   substring of the script path, e.g. "stock" or "libraries/stock/trader"
  --lines      also attribute RAM to source lines and name every site
  --json       print the whole report as JSON
  --all        include libraries, not just scripts nothing else imports
  --sf4 N      Source-File 4 level, 0-3 (default 3; level 1 quarters Singularity costs, 2+ removes them)
  --bn N       BitNode number (default 1; BN4 also removes the Singularity surcharge)
`

function parseArgs(argv) {
  const options = { lines: false, json: false, all: false, sf4: 3, bn: 1 }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === "--lines") options.lines = true
    else if (arg === "--json") options.json = true
    else if (arg === "--all") options.all = true
    else if (arg === "--sf4") options.sf4 = Number(argv[++index])
    else if (arg === "--bn") options.bn = Number(argv[++index])
    else if (arg === "--help" || arg === "-h") options.help = true
    else if (arg.startsWith("--")) throw new Error(`unknown option ${arg}`)
    else options.filter = arg
  }
  return options
}

/** Run the analysis for the CLI options. Attribution is the expensive half, so it follows the flag. */
function analyze(scripts, options = {}) {
  return analyzeScripts(scripts, {
    core: require("./core.cjs"),
    breakdown: Boolean(options.breakdown),
    all: options.all,
    filter: options.filter,
    bitNode: options.bitNode ?? 1,
    sf4: options.sf4 ?? 3,
  })
}

function printTable({ results, game, config, baseCost }) {
  const ok = results.filter((row) => row.error === undefined).sort((a, b) => b.cost - a.cost)
  const failed = results.filter((row) => row.error !== undefined)
  const width = Math.max(12, ...ok.map((row) => row.filename.length))

  console.log(`bitburner-src@${game.commit}${game.dirty ? "+dirty" : ""}`)
  console.log(`BN${config.bitNode}, SF4 ${config.sf4}  ->  Singularity costs x${config.singularityMultiplier}\n`)
  for (const row of ok) console.log(`${row.filename.padEnd(width)}  ${row.cost.toFixed(2).padStart(9)} GB`)
  for (const row of failed) console.log(`${row.filename.padEnd(width)}  ${"error".padStart(9)}     ${row.error}`)
  console.log(
    `\n${ok.length} scripts at ${baseCost} GB base cost each` +
      (config.entryScriptsOnly ? " (entry scripts only — --all for libraries)" : "")
  )
}

/** The sidebar view, in text: total, then every contributing module with its own cost. */
function printModules(results) {
  for (const row of results) {
    if (row.error !== undefined || !row.breakdown?.modules) continue
    const { total, baseCost, scale, modules, unattributed, siteCount } = row.breakdown
    console.log(`\n${row.path}  ${total.toFixed(2)} GB  —  ${modules.length} modules, ${siteCount} sites`)
    if (Math.abs(scale - 1) > 0.005) console.log(`  scaled x${scale.toFixed(3)} to match the game's total`)
    for (const module of modules) {
      const own = Math.abs(module.self - module.subtree) > 0.005 ? `  (own ${module.self.toFixed(2)})` : ""
      console.log(`  ${"  ".repeat(module.depth)}${module.subtree.toFixed(2).padStart(8)} GB  ${module.path}${own}`)
      const indent = `  ${"  ".repeat(module.depth + 1)}`
      for (const name of module.names.slice(0, 3)) {
        const extra = name.references > 0 ? `  +${name.references} reference${name.references === 1 ? "" : "s"}` : ""
        console.log(`${indent}${name.cost.toFixed(2).padStart(7)} GB  ${name.name}${extra}`)
      }
      if (module.names.length > 3) console.log(`${indent}… ${module.names.length - 3} more names`)
    }
    console.log(`  ${baseCost.toFixed(2).padStart(8)} GB  (base cost)`)
    for (const entry of unattributed) {
      console.log(`  ! no source line for ${entry.name} (${entry.cost.toFixed(2)} GB)`)
    }
  }
}

function printLines(results) {
  for (const row of results) {
    if (row.error !== undefined || !row.breakdown?.lines) continue
    const { lines, references } = row.breakdown
    console.log(`\n${row.path}  ${row.cost.toFixed(2)} GB  —  charged at ${lines.length} lines`)
    for (const line of lines.slice(0, 40)) {
      const where = `${line.path}:${line.line}`
      console.log(`  ${line.cost.toFixed(2).padStart(8)} GB  ${where.padEnd(56)}  ${line.names.join(", ")}`)
    }
    if (lines.length > 40) console.log(`  … ${lines.length - 40} more lines`)
    if (references.length) {
      console.log(`  ${references.length} further references, charged where they were first seen:`)
      for (const reference of references.slice(0, 10)) {
        console.log(
          `           ${`${reference.path}:${reference.line}`.padEnd(52)}  ${reference.name} → ${reference.chargedPath}:${reference.chargedLine}`
        )
      }
      if (references.length > 10) console.log(`           … ${references.length - 10} more`)
    }
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) return console.log(USAGE)

  // `core.cjs` reads these once at load; set them before the first require.
  process.env.RAM_SF4 = String(options.sf4)
  process.env.RAM_BN = String(options.bn)

  if (!fs.existsSync(CORE)) await bundleRamCore()
  const report = analyze(buildServer(), { ...options, breakdown: options.lines || Boolean(options.filter) })

  if (options.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    return
  }
  printTable(report)
  if (options.filter || options.lines) printModules(report.results)
  if (options.lines) printLines(report.results)
}

module.exports = { analyze }

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message ?? error)
    process.exitCode = 1
  })
}
