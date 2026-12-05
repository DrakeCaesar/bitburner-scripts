/**
 * Memoises `ScriptTransformer.parseAST`, the only genuinely expensive step in the RAM walk: the
 * calculator re-parses every module in an entry script's import graph, and `pnpm ram` asks about
 * ~70 entry scripts that share most of their graph.
 *
 * `parseAST` is pure (filename, host, code, fileType -> AST) and the walk never mutates the AST, so
 * caching it is safe. Everything else in the module is re-exported untouched.
 */
import * as transformer from "@game/ScriptTransformerReal"

export * from "@game/ScriptTransformerReal"

const cache = new Map()

export function parseAST(scriptName, hostname, code, fileType) {
  const key = `${fileType}\u0000${scriptName}\u0000${code}`
  const cached = cache.get(key)
  if (cached !== undefined) return cached
  const parsed = transformer.parseAST(scriptName, hostname, code, fileType)
  cache.set(key, parsed)
  return parsed
}
