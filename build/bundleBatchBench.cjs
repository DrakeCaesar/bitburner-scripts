const path = require("node:path")
const { buildSync } = require("esbuild")

const ROOT = path.join(__dirname, "..")
const ENTRY = path.join(ROOT, "bench/batch/batchSimCore.ts")
const OUT = path.join(ROOT, "bench/batch/batchSimCore.mjs")

/** Bundle the batch simulator core (game model + shipped batch pipeline) for the Node CLI. */
function bundleBatchBench() {
  buildSync({
    entryPoints: [ENTRY],
    bundle: true,
    format: "esm",
    platform: "neutral",
    outfile: OUT,
    target: "es2022",
    sourcemap: false,
    logLevel: "warning",
    banner: { js: "/* Auto-generated - edit bench/batch/batchSimCore.ts; run pnpm run test:batch */" },
  })
  return OUT
}

module.exports = { bundleBatchBench, ENTRY, OUT }

if (require.main === module) {
  bundleBatchBench()
  console.log(`bundled batch simulator -> ${OUT}`)
}
