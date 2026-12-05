/**
 * Turns `src/` into the file map the game sees: one JavaScript module per source file, keyed the
 * way home stores it (`stockTrader.js`, `libraries/stock/trader.js`, …).
 *
 * The transform must match what viteburner uploads, because the game charges RAM on the file it
 * parses, not on the TypeScript. `ts.transpileModule` with `module: ESNext` produces the same
 * identifiers, imports and statements esbuild does; verified equal across all 237 modules of this
 * repo (see docs/ram-usage.md). It is used instead of esbuild so the RAM core has no native
 * dependency and can be shipped inside a VS Code extension.
 */
const fs = require("node:fs")
const path = require("node:path")
const ts = require("typescript")

const ROOT = path.join(__dirname, "..", "..")
const SRC = path.join(ROOT, "src")
const SCRIPT_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx"])

const COMPILER_OPTIONS = {
  module: ts.ModuleKind.ESNext,
  target: ts.ScriptTarget.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  isolatedModules: true,
  allowJs: true,
  esModuleInterop: true,
  resolveJsonModule: true,
  skipLibCheck: true,
  sourceMap: true,
}

function listSourceFiles(dir = SRC, out = []) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) listSourceFiles(full, out)
    else if (SCRIPT_EXTENSIONS.has(path.extname(entry.name))) out.push(full)
  }
  return out
}

/** `@/x` and `/src/x` are both root-absolute by the time the game sees them; `.ts` imports become `.js`. */
function normalizeSpecifier(specifier) {
  return specifier
    .replace(/^@\//, "")
    .replace(/^\/src\//, "")
    .replace(/^\//, "")
    .replace(/\.(ts|tsx)$/, ".js")
}

function rewriteSpecifiers(code) {
  return code
    .replace(/(from\s*|import\s*\(\s*)(["'])(?:@\/|\/src\/)(.*?)\2/g, "$1$2$3$2")
    .replace(/(from\s*|import\s*\(\s*)(["'])([^"']*?)\.(ts|tsx)(?=["'])/g, "$1$2$3.js")
}

/** Home's key for a source file: relative, forward slashes, `.js`. */
function moduleName(file, root = SRC) {
  return path
    .relative(root, file)
    .replace(/\\/g, "/")
    .replace(/\.(ts|tsx)$/, ".js")
}

/**
 * @returns {{filename: string, code: string, map: object|undefined, sourceFile: string}}
 *   `map` is the decoded source map, used to report TypeScript line numbers.
 */
function transformSource(file, source, root = SRC) {
  const result = ts.transpileModule(source, { compilerOptions: COMPILER_OPTIONS, fileName: file })
  const code = rewriteSpecifiers(result.outputText.replace(/\n\/\/# sourceMappingURL=.*\n?$/, "\n"))
  return {
    filename: moduleName(file, root),
    code,
    map: result.sourceMapText ? JSON.parse(result.sourceMapText) : undefined,
    sourceFile: file,
  }
}

function readModule(file, root = SRC) {
  return transformSource(file, fs.readFileSync(file, "utf8"), root)
}

function buildServer(files = listSourceFiles(), root = SRC) {
  const scripts = new Map()
  for (const file of files) {
    const script = readModule(file, root)
    scripts.set(script.filename, script)
  }
  return scripts
}

/** `from "x"` / `import("x")` on already-transformed code; enough to build the import graph. */
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*)(["'])([^"']+)\1/g

function collectImports(code) {
  const specifiers = []
  for (const match of code.matchAll(SPECIFIER)) specifiers.push(match[2])
  return specifiers
}

/** Repo-relative path of a module's source, for display. */
function sourcePath(script, root = ROOT) {
  const file = script.sourceFile ?? path.join(SRC, script.filename.replace(/\.js$/, ".ts"))
  return path.relative(root, file).replace(/\\/g, "/")
}

module.exports = {
  ROOT,
  SRC,
  COMPILER_OPTIONS,
  SCRIPT_EXTENSIONS,
  listSourceFiles,
  normalizeSpecifier,
  rewriteSpecifiers,
  moduleName,
  transformSource,
  readModule,
  buildServer,
  collectImports,
  sourcePath,
}
