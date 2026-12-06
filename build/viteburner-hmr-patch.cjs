/**
 * Patches viteburner WsAdapter to fix HMR races when many files change at once.
 *
 * Root cause: each chokidar event calls handleHmrMessage() without awaiting the
 * previous run, so dependents can upload while Vite still serves stale dependency
 * transforms (blob: URLs / missing exports).
 *
 * Fix: debounce + serialize uploads, propagate importers on "change", invalidate
 * dependency modules before transform, upload in dependency-first order.
 */
const { resolve, relative } = require("node:path")
const { WsAdapter, logger } = require("viteburner")

const UPLOAD_DEBOUNCE_MS = 80

/** viteburner appends the inline source map after the transformed code, on its own line. */
const SOURCE_MAP_MARKER = "\n//# sourceMappingURL="

/** Split content into [code, trailingSourceMapComment] so rewrites never touch the base64 payload. */
function splitSourceMap(content) {
  const index = content.lastIndexOf(SOURCE_MAP_MARKER)
  if (index < 0) return [content, ""]
  return [content.slice(0, index), content.slice(index)]
}

function slash(str) {
  return str.replace(/\\/g, "/")
}

function fixGamePaths(content) {
  const [code, mapComment] = splitSourceMap(content)
  const fixed = code
    .replace(/\/src\/libraries\//g, "/libraries/")
    .replace(/(\/libraries\/[^'"]+)\.ts(?=['"])/g, "$1.js")
  return fixed + mapComment
}

/**
 * The game's RAM calculator queues the source of an `export ... from` re-export verbatim and then
 * looks it up as a file name: `otherScripts.get("/libraries/foo.js")`. Script names are stored
 * without a leading slash, so the lookup misses and every importer fails with
 * `"/libraries/foo.js" does not exist on server: home` — while the file is right there. Imports are
 * resolved properly; re-exports are not. Nothing in the upload path can fix that, so report it.
 */
const RE_EXPORT_RE = /\bexport\s*(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})\s*from\s*(["'])([^"']+)\1/g

function findRawReExports(content) {
  const found = []
  for (const match of content.matchAll(RE_EXPORT_RE)) {
    const spec = match[2]
    if (/^(https?:)?\/\//.test(spec)) continue
    found.push(spec)
  }
  return found
}

function viteIdToProjectFile(server, id) {
  const root = slash(resolve(server.config.root))
  let normalized = slash(id).replace(/\?.*$/, "")
  if (normalized.startsWith("/@fs")) {
    normalized = normalized.slice("/@fs".length)
  }
  if (normalized.startsWith(root)) {
    return slash(relative(server.config.root, normalized))
  }
  return null
}

async function collectDependencyFiles(server, file, filesInBatch, depMap, visited = new Set()) {
  if (visited.has(file)) return
  visited.add(file)

  const id = server.pathToId(file)
  const mod = await server.moduleGraph.getModuleByUrl(id)
  if (!mod) return

  const deps = depMap.get(file) ?? new Set()
  depMap.set(file, deps)

  for (const imported of mod.importedModules) {
    if (!imported.id) continue
    const depFile = viteIdToProjectFile(server, imported.id)
    if (!depFile || depFile === file) continue
    if (filesInBatch.has(depFile)) {
      deps.add(depFile)
    }
    await collectDependencyFiles(server, depFile, filesInBatch, depMap, visited)
  }
}

function topoSortItems(items, depMap) {
  const byFile = new Map(items.map((item) => [item.file, item]))
  const files = new Set(byFile.keys())
  const inDegree = new Map([...files].map((file) => [file, 0]))
  const dependents = new Map()

  for (const file of files) {
    for (const dep of depMap.get(file) ?? []) {
      if (!files.has(dep)) continue
      inDegree.set(file, (inDegree.get(file) ?? 0) + 1)
      if (!dependents.has(dep)) dependents.set(dep, new Set())
      dependents.get(dep).add(file)
    }
  }

  const queue = [...files].filter((file) => (inDegree.get(file) ?? 0) === 0)
  queue.sort((a, b) => a.localeCompare(b))

  const ordered = []
  while (queue.length) {
    const file = queue.shift()
    ordered.push(byFile.get(file))
    for (const dependent of dependents.get(file) ?? []) {
      const next = (inDegree.get(dependent) ?? 1) - 1
      inDegree.set(dependent, next)
      if (next === 0) {
        queue.push(dependent)
        queue.sort((a, b) => a.localeCompare(b))
      }
    }
  }

  if (ordered.length !== items.length) {
    const missing = items.filter((item) => !ordered.includes(item))
    missing.sort((a, b) => {
      const aLib = a.file.includes("libraries/") ? 0 : 1
      const bLib = b.file.includes("libraries/") ? 0 : 1
      if (aLib !== bLib) return aLib - bLib
      return a.file.localeCompare(b.file)
    })
    return [...ordered, ...missing]
  }

  return ordered
}

async function sortForUpload(server, items) {
  const transformItems = items.filter((item) => item.transform)
  const passthrough = items.filter((item) => !item.transform)
  const filesInBatch = new Set(items.map((item) => item.file))
  const depMap = new Map()

  for (const item of transformItems) {
    await collectDependencyFiles(server, item.file, filesInBatch, depMap)
  }

  return [...topoSortItems(transformItems, depMap), ...passthrough]
}

async function invalidateDependencyTree(server, file, visited = new Set()) {
  if (visited.has(file)) return
  visited.add(file)

  const id = server.pathToId(file)
  const mod = await server.moduleGraph.getModuleByUrl(id)
  if (!mod) {
    await server.invalidateFile(file)
    return
  }

  for (const imported of mod.importedModules) {
    if (!imported.id) continue
    const depFile = viteIdToProjectFile(server, imported.id)
    if (depFile?.startsWith("src/")) {
      await invalidateDependencyTree(server, depFile, visited)
    }
  }

  await server.invalidateFile(file)
}

async function augmentWithImporters(server, data) {
  const root = server.config.root
  const seen = new Set(data.map((item) => item.file))
  const extra = []

  for (const item of data) {
    if (item.event === "unlink") continue

    const changedId = server.pathToId(item.file)
    const changedMod = await server.moduleGraph.getModuleByUrl(changedId)
    if (!changedMod) continue

    for (const mod of server.moduleGraph.idToModuleMap.values()) {
      if (!mod.file) continue

      const importer = slash(relative(root, mod.file))
      if (!importer.startsWith("src/") || seen.has(importer)) continue

      let importsChanged = false
      for (const dep of mod.importedModules) {
        if (dep.id === changedMod.id) {
          importsChanged = true
          break
        }
      }
      if (!importsChanged) continue

      const importerData = server.watchManager.findItem(importer)
      if (!importerData?.transform) continue

      seen.add(importer)
      extra.push({
        file: importer,
        timestamp: item.timestamp,
        initial: item.initial,
        event: "change",
        ...importerData,
      })
    }
  }

  return extra.length ? [...data, ...extra] : data
}

function applyViteburnerHmrPatch() {
  const originalCheckDependencies = WsAdapter.prototype.checkDependencies
  const originalFixImport = WsAdapter.prototype.fixImport
  const originalFetchModule = WsAdapter.prototype.fetchModule

  WsAdapter.prototype.checkDependencies = async function checkDependencies(data) {
    const withViteImporters = await originalCheckDependencies.call(this, data)
    return augmentWithImporters(this.server, withViteImporters)
  }

  WsAdapter.prototype.fixImport = function fixImport(content, data, serverName) {
    const fixed = originalFixImport.call(this, content, data, serverName)
    const withGamePaths = fixGamePaths(fixed)

    const [code] = splitSourceMap(withGamePaths)
    const reExports = findRawReExports(code)
    if (reExports.length) {
      this.reportedReExports ??= new Set()
      const key = `${data.file}:${reExports.join(",")}`
      if (!this.reportedReExports.has(key)) {
        this.reportedReExports.add(key)
        logger.error(
          `sync problem ${data.file}: re-exports ${reExports.map((spec) => `"${spec}"`).join(", ")}. ` +
            `The game does not resolve a re-export's source, so RAM calculation fails with ` +
            `"does not exist on server" even when the file is uploaded. Use import + export.`
        )
      }
    }

    return withGamePaths
  }

  WsAdapter.prototype.fetchModule = async function fetchModule(data) {
    if (data.transform) {
      await invalidateDependencyTree(this.server, data.file)
    }

    let content = await originalFetchModule.call(this, data)
    if (/from\s*['"]blob:/.test(splitSourceMap(content)[0])) {
      await new Promise((resolveRetry) => setTimeout(resolveRetry, 50))
      await invalidateDependencyTree(this.server, data.file)
      content = await originalFetchModule.call(this, data)
      if (/from\s*['"]blob:/.test(splitSourceMap(content)[0])) {
        throw new Error(`stale transform for ${data.file} (blob import); dependency graph not ready`)
      }
    }
    return content
  }

  WsAdapter.prototype.handleHmrMessage = async function handleHmrMessage(data) {
    const isDrain = !data || (Array.isArray(data) && data.length === 0)

    if (!isDrain) {
      if (!Array.isArray(data)) data = [data]
      data = await this.checkDependencies(data)

      for (const item of data) {
        this.buffers.set(item.file, item)
      }
      for (const item of data) {
        logger.info(`hmr ${item.event}`, item.file, "(pending)")
      }
    }

    if (!this.manager.connected) return

    if (!this._hmrFlushPromise) {
      this._hmrFlushPromise = Promise.resolve()
    }

    this._hmrFlushPromise = this._hmrFlushPromise.then(() => this._scheduleHmrFlush(isDrain))
    await this._hmrFlushPromise
  }

  WsAdapter.prototype._scheduleHmrFlush = async function _scheduleHmrFlush(immediate) {
    if (this._hmrFlushTimer) {
      clearTimeout(this._hmrFlushTimer)
      this._hmrFlushTimer = undefined
    }

    if (!immediate) {
      await new Promise((resolveFlush) => {
        this._hmrFlushTimer = setTimeout(resolveFlush, UPLOAD_DEBOUNCE_MS)
      })
    }

    while (this.buffers.size) {
      const pending = [...this.buffers.values()]
      const ordered = await sortForUpload(this.server, pending)

      for (const item of ordered) {
        const latest = this.buffers.get(item.file)
        if (!latest) continue
        await this.uploadFile(latest)
      }
    }
  }
}

module.exports = { applyViteburnerHmrPatch, findRawReExports, fixGamePaths, splitSourceMap }
