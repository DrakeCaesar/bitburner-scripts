/**
 * Stand-in for the game's `src/Paths/ScriptFilePath.ts`.
 *
 * The real file pulls in `Paths/Directory.ts`, which imports `Paths/ContentFile.ts` and `lodash`
 * for validation helpers that RAM calculation never reaches. The path arithmetic below mirrors the
 * game's `resolveFilePath` / `resolveValidatedDirectory` so a relative import resolves to the same
 * map key the game would look up. No RAM logic lives here.
 */
export const legacyScriptExtension = ".script"
export const validScriptExtensions = [".js", ".jsx", ".ts", ".tsx", legacyScriptExtension]

export function hasScriptExtension(path) {
  return validScriptExtensions.some((extension) => path.endsWith(extension))
}

/** Same loop as `ScriptTransformer.getModuleScript`: try each extension in turn. */
export function resolveModuleSpecifier(specifier, base, scripts) {
  for (const extension of validScriptExtensions) {
    const filename = resolveScriptFilePath(specifier, base, extension)
    if (filename !== null && scripts.has(filename)) return filename
  }
  return undefined
}

export function resolveScriptFilePath(path, base = "", extensionToAdd) {
  if (extensionToAdd && !path.endsWith(extensionToAdd)) path = path + extensionToAdd
  const resolved = resolveFilePath(path, base)
  return resolved !== null && hasScriptExtension(resolved) ? resolved : null
}

function resolveFilePath(path, base) {
  // A specifier that does not start with "." is treated as root-absolute; the leading "/" is not
  // part of the key stored on the server.
  if (!path.startsWith(".")) return path.replace(/^\/+/, "")

  const slash = path.lastIndexOf("/")
  const directory = resolveValidatedDirectory(path.slice(0, slash + 1), base.replace(/[^/]+\.[^/]+$/, ""))
  if (directory === null) return null
  return directory + path.slice(slash + 1)
}

function resolveValidatedDirectory(relative, absolute) {
  if (!relative) return absolute
  const absoluteParts = absolute.split(/(?<=\/)/).filter(Boolean)
  for (const part of relative.split(/(?<=\/)/)) {
    if (!part || part === "./") continue
    if (part === "../") {
      if (!absoluteParts.length) return null
      absoluteParts.pop()
      continue
    }
    absoluteParts.push(part)
  }
  return absoluteParts.join("")
}
