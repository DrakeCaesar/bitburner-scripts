const path = require("node:path")
const fs = require("node:fs")
const { buildSync } = require("esbuild")

const ROOT = path.join(__dirname, "..")
const ENTRY = path.join(ROOT, "src/libraries/stock/simWorker.entry.ts")
const OUT = path.join(ROOT, "src/libraries/stock/simWorker.js")

/**
 * Bundle the backdrop simulation into one IIFE with no imports, so the trader can read it as text
 * and run it as a Web Worker from a blob (see src/libraries/stock/simBridge.ts). The `.js` is
 * generated: edit the `.entry.ts`.
 */
function bundleStockSimWorker() {
  const result = buildSync({
    entryPoints: [ENTRY],
    bundle: true,
    format: "iife",
    platform: "browser",
    write: false,
    target: "es2020",
    sourcemap: false,
    logLevel: "silent",
  })
  const code =
    "/* Auto-generated — edit src/libraries/stock/simWorker.entry.ts */\n" + result.outputFiles[0].text + "\n"
  fs.writeFileSync(OUT, code)
  return code
}

module.exports = { bundleStockSimWorker, ENTRY, OUT }

if (require.main === module) {
  const code = bundleStockSimWorker()
  console.log(`bundled stock sim worker -> ${path.relative(ROOT, OUT)} (${Math.round(code.length / 1024)} KB)`)
}
