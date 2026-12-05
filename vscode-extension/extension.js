/**
 * Bitburner RAM — a sidebar tree plus an editor margin column, fed by the same calculator the game
 * runs (see ../build/ram). Nothing here computes RAM; it only presents `analyzeScripts` output.
 *
 * The margin column is uniform: every line is padded to the same width, so the code stays aligned
 * instead of shifting only on annotated lines. `bitburnerRam.reserveColumn` turns the padding off.
 */
const path = require("node:path")
const vscode = require("vscode")

const { buildServer, listSourceFiles, transformSource, moduleName, normalizeSpecifier } = require("./ram/scripts.cjs")
const { analyzeScripts } = require("./ram/analyze.cjs")

const ROOT_ID = "bitburnerRam.scripts"
const DEBOUNCE_MS = 300
/** `1024.00 GB` — the widest label the column ever needs. */
const COLUMN_WIDTH = 10
const NBSP = "\u00a0"

let context
let root
let srcDir
/** module name -> uploaded JS, kept in step with the editor. */
let scripts = new Map()
/** Last whole-workspace report (costs only), for the tree. */
let report = { results: [], game: { commit: "?", dirty: false } }
/** Last attributed report for the file on screen. */
let active
/** module name -> attributed report, cleared whenever the map or the settings change. */
const analysisCache = new Map()
let core
let tree
let statusBar
let decorationTypes
let timer

function settings() {
  const config = vscode.workspace.getConfiguration("bitburnerRam")
  return {
    sf4: config.get("sf4", 3),
    bitNode: config.get("bitNode", 1),
    showTotal: config.get("showTotal", true),
    showImportCosts: config.get("showImportCosts", true),
    showLineCosts: config.get("showLineCosts", true),
    reserveColumn: config.get("reserveColumn", true),
  }
}

/** The bundle reads the Singularity surcharge from the environment once, at load. */
function loadCore() {
  const { sf4, bitNode } = settings()
  process.env.RAM_SF4 = String(sf4)
  process.env.RAM_BN = String(bitNode)
  const resolved = require.resolve("./ram/core.cjs")
  delete require.cache[resolved]
  core = require(resolved)
}

// ---------------------------------------------------------------------------------------------
// workspace -> module map
// ---------------------------------------------------------------------------------------------

function resolveWorkspace() {
  const editor = vscode.window.activeTextEditor
  const fromEditor = editor && vscode.workspace.getWorkspaceFolder?.(editor.document.uri)
  const folder = fromEditor ?? vscode.workspace.workspaceFolders?.[0]
  if (!folder) return false
  root = folder.uri.fsPath
  srcDir = path.join(root, "src")
  return true
}

function rebuild() {
  if (!resolveWorkspace()) return false
  scripts = buildServer(listSourceFiles(srcDir), srcDir)
  analysisCache.clear()
  return true
}

/** Re-transform one open document so unsaved edits are priced too. */
function syncDocument(document) {
  if (!srcDir) return false
  const file = document.uri.fsPath
  const relative = path.relative(srcDir, file)
  if (relative.startsWith("..") || path.isAbsolute(relative)) return false
  if (!/\.(ts|tsx|js|jsx)$/.test(file)) return false
  try {
    const script = transformSource(file, document.getText(), srcDir)
    scripts.set(script.filename, script)
    // The graph changed for this module and for everything that imports it.
    analysisCache.clear()
    return true
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------------------------
// presentation helpers
// ---------------------------------------------------------------------------------------------

const gb = (value) => `${value.toFixed(2)} GB`
const pad = (label) => label.padStart(COLUMN_WIDTH, NBSP)
const filler = () => NBSP.repeat(COLUMN_WIDTH)

/** Repo-relative path of a module's source, for display and for opening files. */
function displayPath(filename) {
  const script = scripts.get(filename)
  if (!script) return filename
  return path.relative(root ?? "", script.sourceFile).replace(/\\/g, "/")
}

function ensureDecorationTypes() {
  if (decorationTypes) return decorationTypes
  const base = { rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed }
  decorationTypes = {
    total: vscode.window.createTextEditorDecorationType({
      ...base,
      before: { color: new vscode.ThemeColor("charts.green"), fontWeight: "bold", margin: "0 0.6em 0 0" },
    }),
    import: vscode.window.createTextEditorDecorationType({
      ...base,
      before: { color: new vscode.ThemeColor("charts.blue"), margin: "0 0.6em 0 0" },
    }),
    line: vscode.window.createTextEditorDecorationType({
      ...base,
      before: { color: new vscode.ThemeColor("charts.blue"), margin: "0 0.6em 0 0" },
    }),
    shared: vscode.window.createTextEditorDecorationType({
      ...base,
      before: { color: new vscode.ThemeColor("disabledForeground"), margin: "0 0.6em 0 0" },
    }),
    filler: vscode.window.createTextEditorDecorationType({
      ...base,
      before: { color: "transparent", margin: "0 0.6em 0 0" },
    }),
  }
  if (context) context.subscriptions.push(...Object.values(decorationTypes))
  return decorationTypes
}

function clearDecorations(editor) {
  for (const type of Object.values(ensureDecorationTypes())) editor.setDecorations(type, [])
}

/** Source line -> import cost for this file, using the resolution the game itself made. */
function importCostsByLine(document, module) {
  const byLine = new Map()
  if (!module) return byLine
  const costs = new Map()
  for (const imported of module.imports) {
    if (imported.cost) costs.set(imported.module, imported.cost)
  }
  for (let index = 0; index < document.lineCount; index++) {
    const match = /(?:\bfrom\s*(?:\(\s*)?|\bimport\s*\(?\s*)(["'])([^"']+)\1/.exec(document.lineAt(index).text)
    if (!match) continue
    const resolved = core.resolveModuleSpecifier(normalizeSpecifier(match[2]), module.filename, scripts)
    const cost = resolved === undefined ? undefined : costs.get(resolved)
    if (cost) byLine.set(index, { cost, specifier: match[2], module: resolved })
  }
  return byLine
}

function decorate(editor, analysis) {
  const types = ensureDecorationTypes()
  const document = editor.document
  const config = settings()

  if (!analysis || analysis.error) {
    clearDecorations(editor)
    return
  }

  const module = analysis.breakdown.modules.find((entry) => entry.filename === analysis.filename)

  // Lines that carry a charge: the whole cost of every name first referenced there.
  const chargedByLine = new Map()
  for (const line of analysis.breakdown.lines) {
    if (line.module !== analysis.filename) continue
    const key = line.line - 1
    if (!chargedByLine.has(key)) chargedByLine.set(key, { cost: 0, names: new Set() })
    chargedByLine.get(key).cost += line.cost
    for (const name of line.names) chargedByLine.get(key).names.add(name)
  }

  // Lines that only mention a name already charged elsewhere: no cost of their own.
  const sharedByLine = new Map()
  for (const reference of analysis.breakdown.references) {
    if (reference.module !== analysis.filename) continue
    const key = reference.line - 1
    if (!sharedByLine.has(key)) sharedByLine.set(key, [])
    sharedByLine.get(key).push(reference)
  }

  const importByLine = config.showImportCosts ? importCostsByLine(document, module) : new Map()

  const totalOptions = []
  const importOptions = []
  const lineOptions = []
  const sharedOptions = []
  const fillerOptions = []

  for (let index = 0; index < document.lineCount; index++) {
    const position = new vscode.Position(index, 0)
    const range = new vscode.Range(position, position)
    const imported = importByLine.get(index)
    const charged = chargedByLine.get(index)
    const shared = sharedByLine.get(index)

    const isTotal = config.showTotal && index === 0
    const label = isTotal
      ? gb(analysis.cost)
      : imported
        ? gb(imported.cost)
        : config.showLineCosts && charged
          ? gb(charged.cost)
          : undefined

    if (label === undefined) {
      if (config.showLineCosts && shared) {
        const hover = new vscode.MarkdownString()
        hover.appendMarkdown(`**Already charged**\n\n`)
        for (const reference of shared) {
          hover.appendMarkdown(
            `- \`${reference.name}\` — ${gb(reference.cost)} charged at ${reference.chargedPath}:${reference.chargedLine}\n`
          )
        }
        hover.appendMarkdown(`\nA name is charged once per script, at its first reference.\n`)
        sharedOptions.push({ range, renderOptions: { before: { contentText: pad("↳") } }, hoverMessage: hover })
        continue
      }
      if (config.reserveColumn) fillerOptions.push({ range, renderOptions: { before: { contentText: filler() } } })
      continue
    }

    const hover = new vscode.MarkdownString()
    let bucket = lineOptions
    if (isTotal) bucket = totalOptions
    else if (imported) bucket = importOptions

    if (isTotal) {
      hover.appendMarkdown(`**${path.basename(analysis.path)} — ${gb(analysis.cost)}**\n\n`)
      hover.appendMarkdown(
        `base cost ${gb(analysis.breakdown.baseCost)} across ${analysis.breakdown.modules.length} modules\n`
      )
      if (analysis.capped) hover.appendMarkdown(`\n_Capped at the game's 1024 GB maximum._\n`)
      if (Math.abs(analysis.breakdown.scale - 1) > 0.005) {
        hover.appendMarkdown(`\n_Line costs scaled x${analysis.breakdown.scale.toFixed(3)} to match._\n`)
      }
      const top = analysis.breakdown.modules.filter((entry) => entry !== module && entry.subtree > 0)
      if (top.length) {
        hover.appendMarkdown("\n")
        for (const entry of top.slice(0, 8)) hover.appendMarkdown(`- ${entry.path} — ${gb(entry.subtree)}\n`)
      }
    } else if (imported) {
      const target = analysis.breakdown.modules.find((entry) => entry.filename === imported.module)
      hover.appendMarkdown(`**Import — ${gb(imported.cost)}**\n\n\`${imported.specifier}\`\n`)
      if (target) {
        hover.appendMarkdown(`\n${target.path}: ${gb(target.subtree)} including its own imports\n`)
        for (const name of target.names.slice(0, 8)) hover.appendMarkdown(`- ${name.name} — ${gb(name.cost)}\n`)
      }
    } else {
      hover.appendMarkdown(`**${gb(charged.cost)} charged here**\n\n`)
      for (const name of charged.names) hover.appendMarkdown(`- \`${name}\`\n`)
      const alsoHere = shared?.filter((reference) => charged.names.has(reference.name)) ?? []
      if (alsoHere.length) {
        hover.appendMarkdown(`\nAlso referenced later in this file, not charged again.\n`)
      }
    }

    bucket.push({ range, renderOptions: { before: { contentText: pad(label) } }, hoverMessage: hover })
  }

  editor.setDecorations(types.total, totalOptions)
  editor.setDecorations(types.import, importOptions)
  editor.setDecorations(types.line, lineOptions)
  editor.setDecorations(types.shared, sharedOptions)
  editor.setDecorations(types.filler, fillerOptions)
}

// ---------------------------------------------------------------------------------------------
// status bar
// ---------------------------------------------------------------------------------------------

function updateStatusBar(analysis) {
  if (!statusBar) return
  if (!analysis) {
    statusBar.hide()
    return
  }
  if (analysis.error) {
    statusBar.text = "$(warning) RAM: error"
    statusBar.tooltip = analysis.error
    statusBar.show()
    return
  }
  const { sf4, bitNode } = settings()
  statusBar.text = `$(database) ${gb(analysis.cost)}`
  statusBar.tooltip = `${analysis.path}\nBN${bitNode}, SF4 ${sf4}\nbitburner-src@${report.game.commit}${
    report.game.dirty ? "+dirty" : ""
  }`
  statusBar.command = "bitburnerRam.copyReport"
  statusBar.show()
}

// ---------------------------------------------------------------------------------------------
// sidebar tree
// ---------------------------------------------------------------------------------------------

function analysisFor(filename) {
  const cached = analysisCache.get(filename)
  if (cached) return cached
  if (!scripts.has(filename)) return undefined
  try {
    const { bitNode, sf4 } = settings()
    const rows = analyzeScripts(scripts, {
      core,
      breakdown: true,
      filter: filename,
      bitNode,
      sf4,
      pathOf: displayPath,
    })
    const row = rows.results.find((entry) => entry.filename === filename)
    if (row) analysisCache.set(filename, row)
    return row
  } catch {
    return undefined
  }
}

function openCommand(filename, line) {
  const script = scripts.get(filename)
  if (!script) return undefined
  const uri = vscode.Uri.file(script.sourceFile)
  const selection = new vscode.Range(new vscode.Position(line ?? 0, 0), new vscode.Position(line ?? 0, 0))
  return { command: "vscode.open", title: "Open", arguments: [uri, { selection, preview: true }] }
}

class RamTreeProvider {
  constructor() {
    this.emitter = new vscode.EventEmitter()
    this.onDidChangeTreeData = this.emitter.event
  }

  refresh() {
    this.emitter.fire()
  }

  getChildren(element) {
    if (!element) {
      return report.results
        .filter((row) => row.error === undefined)
        .sort((a, b) => b.cost - a.cost)
        .map((row) => ({ kind: "script", row }))
    }
    if (element.kind === "script") {
      const analysis = analysisFor(element.row.filename)
      return analysis ? this.childrenOf(analysis, element.row.filename) : []
    }
    if (element.kind === "module") {
      const analysis = analysisFor(element.analysis.filename)
      return analysis ? this.childrenOf(analysis, element.module.filename) : []
    }
    return []
  }

  childrenOf(analysis, filename) {
    const modules = analysis.breakdown.modules
    const own = modules.find((entry) => entry.filename === filename)
    const children = modules
      .filter((entry) => entry.parent === filename)
      .sort((a, b) => b.subtree - a.subtree)
      .map((module) => ({ kind: "module", analysis, module }))
    const names = (own?.names ?? []).map((name) => ({ kind: "name", analysis, module: own, name }))
    return [...children, ...names]
  }

  getTreeItem(element) {
    if (element.kind === "script") {
      const item = new vscode.TreeItem(path.basename(element.row.path), vscode.TreeItemCollapsibleState.Collapsed)
      item.id = `script:${element.row.filename}`
      item.description = gb(element.row.cost) + (element.row.capped ? " (cap)" : "")
      item.tooltip = new vscode.MarkdownString(
        `**${element.row.path}** — ${gb(element.row.cost)}\n\nBN${settings().bitNode}, SF4 ${settings().sf4}`
      )
      item.contextValue = "script"
      item.iconPath = new vscode.ThemeIcon("file-code")
      item.command = openCommand(element.row.filename)
      return item
    }

    if (element.kind === "module") {
      const module = element.module
      const item = new vscode.TreeItem(module.path, vscode.TreeItemCollapsibleState.Collapsed)
      item.id = `module:${element.analysis.filename}:${module.filename}`
      item.description =
        Math.abs(module.self - module.subtree) > 0.005
          ? `${gb(module.subtree)} (own ${gb(module.self)})`
          : gb(module.subtree)
      item.tooltip = new vscode.MarkdownString(`**${module.path}** — ${gb(module.subtree)}\n`)
      item.iconPath = new vscode.ThemeIcon("library")
      item.command = openCommand(module.filename, module.names[0]?.line - 1)
      return item
    }

    const name = element.name
    const item = new vscode.TreeItem(name.name, vscode.TreeItemCollapsibleState.None)
    item.id = `name:${element.analysis.filename}:${name.filename}:${name.name}`
    item.description =
      gb(name.cost) + (name.references > 0 ? ` +${name.references} ref${name.references === 1 ? "" : "s"}` : "")
    item.tooltip = new vscode.MarkdownString(
      `**${name.name}** — ${gb(name.cost)}\n\ncharged once, at ${name.filename}:${name.line}\n` +
        (name.references > 0 ? `${name.references} further reference${name.references === 1 ? "" : "s"}\n` : "")
    )
    item.iconPath = new vscode.ThemeIcon("symbol-method")
    item.command = openCommand(name.filename, name.line - 1)
    return item
  }
}

// ---------------------------------------------------------------------------------------------
// wiring
// ---------------------------------------------------------------------------------------------

/** Re-price the active editor: attribute its module, then repaint margins and status bar. */
function refreshActive() {
  const editor = vscode.window.activeTextEditor
  if (!editor || !srcDir) {
    if (editor) clearDecorations(editor)
    updateStatusBar(undefined)
    return
  }
  const relative = path.relative(srcDir, editor.document.uri.fsPath)
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    clearDecorations(editor)
    updateStatusBar(undefined)
    return
  }

  const name = moduleName(editor.document.uri.fsPath, srcDir)
  syncDocument(editor.document)
  active = analysisFor(name)
  decorate(editor, active)
  updateStatusBar(active)
}

/** Debounced entry point for text and editor churn. */
function scheduleRefresh() {
  if (timer) clearTimeout(timer)
  timer = setTimeout(() => {
    timer = undefined
    try {
      refreshActive()
    } catch (error) {
      console.error("[bitburner-ram]", error)
    }
  }, DEBOUNCE_MS)
}

/** Re-price the whole workspace for the sidebar, then repaint the active editor. */
function fullRefresh() {
  if (statusBar) {
    statusBar.text = "$(sync~spin) RAM: costing scripts…"
    statusBar.show()
  }
  rebuild()
  const { bitNode, sf4 } = settings()
  report = analyzeScripts(scripts, { core, bitNode, sf4, pathOf: displayPath })
  analysisCache.clear()
  if (tree) tree.refresh()
  refreshActive()
}

/** A full pass costs a few seconds; a burst of saves should pay for it once. */
let fullTimer
function scheduleFullRefresh() {
  if (fullTimer) clearTimeout(fullTimer)
  fullTimer = setTimeout(() => {
    fullTimer = undefined
    try {
      fullRefresh()
    } catch (error) {
      console.error("[bitburner-ram]", error)
    }
  }, 1500)
}

function activate(extensionContext) {
  context = extensionContext
  loadCore()

  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100)
  context.subscriptions.push(statusBar)

  tree = new RamTreeProvider()
  context.subscriptions.push(vscode.window.registerTreeDataProvider(ROOT_ID, tree))

  context.subscriptions.push(
    vscode.commands.registerCommand("bitburnerRam.refresh", () => {
      loadCore()
      fullRefresh()
    }),
    vscode.commands.registerCommand("bitburnerRam.copyReport", async () => {
      if (!active || active.error) return
      const { modules, baseCost } = active.breakdown
      const own = modules.find((entry) => entry.depth === 0)
      const lines = [`${active.path}  ${gb(active.cost)}`]
      lines.push(`  ${gb(own ? own.self : 0).padStart(10)}  (this file)`)
      for (const module of modules.filter((entry) => entry.depth === 1 && entry.subtree > 0)) {
        lines.push(`  ${gb(module.subtree).padStart(10)}  ${module.path}`)
      }
      lines.push(`  ${gb(baseCost).padStart(10)}  (base cost)`)
      await vscode.env.clipboard.writeText(lines.join("\n"))
      void vscode.window.showInformationMessage(`Copied ${active.path} RAM report`)
    }),
    vscode.window.onDidChangeActiveTextEditor(() => scheduleRefresh()),
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (event.document === vscode.window.activeTextEditor?.document) scheduleRefresh()
    }),
    vscode.workspace.onDidSaveTextDocument(() => scheduleFullRefresh()),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration && !event.affectsConfiguration("bitburnerRam")) return
      loadCore()
      fullRefresh()
    })
  )

  // Transpiling 200+ modules takes a moment; stay off the activation path.
  setTimeout(() => {
    try {
      fullRefresh()
    } catch (error) {
      console.error("[bitburner-ram]", error)
    }
  }, 0)

  return { provider: tree }
}

function deactivate() {
  if (timer) clearTimeout(timer)
  if (fullTimer) clearTimeout(fullTimer)
  timer = undefined
  fullTimer = undefined
  analysisCache.clear()
  scripts = new Map()
}

module.exports = { activate, deactivate }
