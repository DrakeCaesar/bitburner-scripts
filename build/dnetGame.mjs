import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { resolve, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { build } from "esbuild"

const root = fileURLToPath(new URL("../", import.meta.url))
const checkout = resolve(process.env.BITBURNER_SRC ?? resolve(root, "../bitburner-src"))
const src = resolve(checkout, "src")
const host = resolve(root, "bench/dnet/game/host.mjs")
const virtual = "virtual:dnet-game"

// Keep the game modules intact. Only substitute dependencies on the rest of Bitburner
// (UI, persistence, the Netscript host, and rewards outside the crawl).
const boundaries = new Set(
  [
    "Server/BaseServer",
    "Hacknet/HacknetServer",
    "Server/Server",
    "Script/RunningScript",
    "utils/JSONReviver",
    "utils/GenericReviver",
    "Netscript/NetscriptHelpers",
    "Netscript/ErrorMessages",
    "Netscript/killWorkerScript",
    "NetscriptWorker",
    "Script/ScriptHelpers",
    "Server/ServerHelpers",
    "Terminal",
    "BitNode/BitNode",
    "BitNode/BitNodeUtils",
    "ui/formatNumber",
    "utils/helpers/exceptionAlert",
    "Paths/TextFilePath",
    "Paths/CacheFilePath",
    "Paths/Directory",
    "utils/TypeAssertion",
    "Settings/Settings",
    "DarkNet/effects/cacheFiles",
    "DarkNet/effects/webstorm",
    "DarkNet/effects/phishing",
    "NetscriptFunctions/StockMarket",
  ].map((p) => resolve(src, p))
)

async function bundleGame() {
  if (!existsSync(resolve(src, "NetscriptFunctions/Darknet.ts"))) {
    throw Error(`Darknet simulator requires a game checkout at ${checkout}. Set BITBURNER_SRC to its location.`)
  }
  const git = (...args) => execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).trim()
  const revision = git("rev-parse", "--short=12", "HEAD") + (git("status", "--porcelain", "--", "src") ? "+dirty" : "")
  const result = await build({
    entryPoints: [resolve(root, "bench/dnet/game/engine.mjs")],
    bundle: true,
    write: false,
    format: "esm",
    define: { __DNET_REVISION__: JSON.stringify(revision) },
    alias: { "@enums": resolve(src, "Enums.ts"), "@player": host, "@game": src },
    plugins: [
      {
        name: "dnet-headless-host",
        setup(b) {
          b.onResolve({ filter: /.*/ }, ({ path, importer }) => {
            if (!importer.startsWith(src + "/")) return
            if (path === "lodash" || boundaries.has(resolve(dirname(importer), path))) return { path: host }
          })
        },
      },
    ],
  })
  return result.outputFiles[0].text
}

export function dnetGameVite(includeLicense = false) {
  return {
    name: "dnet-game",
    resolveId: (id) => (id === virtual ? `\0${virtual}` : null),
    load: (id) => (id === `\0${virtual}` ? bundleGame() : null),
    generateBundle() {
      if (includeLicense)
        this.emitFile({
          type: "asset",
          fileName: "bench/dnet/bitburner-license.txt",
          source: readFileSync(resolve(checkout, "license.txt")),
        })
    },
  }
}

export const dnetGameEsbuild = {
  name: "dnet-game",
  setup(b) {
    b.onResolve({ filter: /^virtual:dnet-game$/ }, () => ({ path: virtual, namespace: virtual }))
    b.onLoad({ filter: /.*/, namespace: virtual }, async () => ({ contents: await bundleGame() }))
  },
}
