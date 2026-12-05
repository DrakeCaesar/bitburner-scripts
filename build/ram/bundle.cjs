/**
 * Bundles the game's RAM calculator (not a copy of it) into `build/ram/core.cjs`.
 *
 * Source of truth is a bitburner-src checkout — `BITBURNER_SRC`, defaulting to a sibling of this
 * repo. Only four browser-only modules are replaced by shims (see ./shims): `@player`,
 * `@babel/standalone`, `@swc/wasm-web` and `Paths/ScriptFilePath` (which drags in lodash and the
 * content-file registry). The RAM walker, the cost table and the module graph are the game's.
 */
const path = require("node:path")
const fs = require("node:fs")
const { execFileSync } = require("node:child_process")
const { build } = require("esbuild")

const ROOT = path.join(__dirname, "..", "..")
const GAME = process.env.BITBURNER_SRC ?? path.join(ROOT, "..", "bitburner-src")
const OUT = path.join(__dirname, "core.cjs")

const shim = (name) => path.join(__dirname, "shims", name)

function gameInfo() {
  const git = (...args) => execFileSync("git", ["-C", GAME, ...args], { encoding: "utf8" }).trim()
  try {
    return { commit: git("rev-parse", "--short", "HEAD"), dirty: git("status", "--porcelain") !== "" }
  } catch {
    return { commit: "unknown", dirty: true }
  }
}

function shimPlugin() {
  return {
    name: "bitburner-ram-shims",
    setup(build) {
      build.onResolve({ filter: /^@player$/ }, () => ({ path: shim("player.js") }))
      build.onResolve({ filter: /^@babel\/standalone$/ }, () => ({ path: shim("babelStandalone.js") }))
      build.onResolve({ filter: /^@swc\/wasm-web$/ }, () => ({ path: shim("swcWasm.js") }))
      build.onResolve({ filter: /(^|\/)Paths\/ScriptFilePath(\.ts)?$/ }, () => ({ path: shim("scriptFilePath.js") }))
      build.onResolve({ filter: /(^|\/)utils\/ScriptTransformer(\.ts)?$/ }, () => ({
        path: shim("scriptTransformer.js"),
      }))
    },
  }
}

/** Bundle the RAM core. Throws with the checkout path when it is missing. */
async function bundleRamCore() {
  const ramCalculations = path.join(GAME, "src", "Script", "RamCalculations.ts")
  if (!fs.existsSync(ramCalculations)) {
    throw new Error(
      `bitburner-src not found at ${GAME}\n` +
        `Set BITBURNER_SRC to a bitburner-src checkout (the RAM calculator is imported from it, never copied).`
    )
  }

  const { commit, dirty } = gameInfo()
  await build({
    entryPoints: [path.join(__dirname, "core.js")],
    bundle: true,
    format: "cjs",
    platform: "node",
    outfile: OUT,
    target: "node18",
    logLevel: "silent",
    sourcemap: false,
    // The game's files live outside this repo, so bare specifiers must be looked up here.
    nodePaths: [path.join(ROOT, "node_modules")],
    plugins: [shimPlugin()],
    alias: {
      "@game/RamCalculations": ramCalculations,
      "@game/RamCostGenerator": path.join(GAME, "src", "Netscript", "RamCostGenerator.ts"),
      "@shim/ScriptFilePath": shim("scriptFilePath.js"),
      "@game/ScriptTransformerReal": path.join(GAME, "src", "utils", "ScriptTransformer.ts"),
    },
    define: {
      __GAME_COMMIT__: JSON.stringify(commit),
      __GAME_DIRTY__: JSON.stringify(dirty),
    },
  })
  return { out: OUT, game: GAME, commit, dirty }
}

module.exports = { bundleRamCore, OUT, GAME }

if (require.main === module) {
  bundleRamCore().then((result) => {
    const size = (fs.statSync(result.out).size / 1024).toFixed(0)
    console.log(
      `bundled RAM core -> ${result.out} (${size} KB) from ${result.game}@${result.commit}${result.dirty ? "+dirty" : ""}`
    )
  })
}
