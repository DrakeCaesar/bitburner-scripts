/**
 * Answers "does this match Viteburner?" without touching the running dev server or the game.
 *
 * `pnpm dev` uploads what Vite's dev pipeline emits, after Viteburner's `fixImportPath` rewrites
 * top-level import specifiers to `/folder/file.js`. The game then prices *that* text. So the check is
 * module by module:
 *
 *   vite.transformRequest("/src/…") → rewrite specifiers the way upload does → game calculator,
 *   versus
 *   our ts.transpileModule output → game calculator.
 *
 * If the two costs and the two `entries` agree for every module, then for every script the game will
 * charge exactly what this repo's tool (and therefore the editor extension) shows.
 */
const path = require("node:path")
const { buildServer, listSourceFiles, rewriteSpecifiers, ROOT, SRC } = require("./scripts.cjs")

const round = (n) => Math.round((n + Number.EPSILON) * 100) / 100
const key = (entries) =>
  entries
    .map((entry) => `${entry.type}:${entry.name}:${round(entry.cost)}`)
    .sort()
    .join("|")

async function main() {
  const { createServer } = await import("vite")
  const server = await createServer({
    configFile: path.join(ROOT, "vite.config.mts"),
    // No HMR socket: a second watcher would collide with the running `pnpm dev` on port 24678.
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
    logLevel: "silent",
  })

  try {
    const files = listSourceFiles(SRC)
    const ours = buildServer(files, SRC)
    const theirs = new Map()
    const failed = []

    for (const script of ours.values()) {
      const url = `/${path.relative(ROOT, script.sourceFile).replace(/\\/g, "/")}`
      const result = await server.transformRequest(url)
      if (!result || typeof result.code !== "string") {
        failed.push(`${script.filename}: vite returned nothing for ${url}`)
        continue
      }
      theirs.set(script.filename, { ...script, code: rewriteSpecifiers(result.code) })
    }

    // Price the two sets against their own module maps, exactly as the game would.
    const core = require("./core.cjs")
    const mismatched = []
    for (const [filename, oursScript] of ours) {
      const viteScript = theirs.get(filename)
      if (!viteScript) continue
      const a = core.calculateRamUsage(oursScript.code, filename, "home", ours)
      const b = core.calculateRamUsage(viteScript.code, filename, "home", theirs)
      if (a.errorCode !== undefined || b.errorCode !== undefined) {
        mismatched.push(`${filename}: error (ours ${a.errorCode}, vite ${b.errorCode})`)
        continue
      }
      if (Math.abs(a.cost - b.cost) > 0.005 || key(a.entries) !== key(b.entries)) {
        mismatched.push(`${filename}: ours ${round(a.cost)} vs vite ${round(b.cost)}`)
      }
    }

    console.log(`bitburner-src@${core.GAME_COMMIT}${core.GAME_DIRTY ? "+dirty" : ""}`)
    console.log(`compared ${theirs.size} of ${ours.size} modules against Vite's output`)

    const problems = [...failed, ...mismatched]
    if (problems.length) {
      for (const problem of problems.slice(0, 25)) console.log(`  ! ${problem}`)
      if (problems.length > 25) console.log(`  … ${problems.length - 25} more`)
      process.exitCode = 1
      return
    }
    console.log("every module prices identically: cost and breakdown match viteburner")
  } finally {
    await server.close()
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
