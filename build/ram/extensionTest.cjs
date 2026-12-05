/**
 * Loads the packaged extension against a fake `vscode` API and checks what it renders.
 *
 * There is no way to drive a real editor from here, so the fake records exactly the two things the
 * extension produces: decoration options per type, and tree items. Assertions use the same numbers
 * `analyzeScripts` gives the CLI, so a divergence between the two surfaces fails here.
 */
const assert = require("node:assert")
const fs = require("node:fs")
const path = require("node:path")
const Module = require("node:module")

const ROOT = path.join(__dirname, "..", "..")
const STAGE = path.join(ROOT, "dist", "extension")
const SRC = path.join(ROOT, "src")

function fakeVscode({ file }) {
  const decorations = new Map()
  const commands = new Map()
  const clipboard = { text: "" }
  const config = {
    sf4: 3,
    bitNode: 1,
    showTotal: true,
    showImportCosts: true,
    showLineCosts: true,
    reserveColumn: true,
  }

  class Position {
    constructor(line, character) {
      this.line = line
      this.character = character
    }
  }
  class Range {
    constructor(start, end) {
      this.start = start
      this.end = end
    }
  }
  class MarkdownString {
    constructor() {
      this.value = ""
    }
    appendMarkdown(text) {
      this.value += text
      return this
    }
  }
  class EventEmitter {
    constructor() {
      this.listeners = []
      this.event = (listener) => {
        this.listeners.push(listener)
        return { dispose() {} }
      }
    }
    fire() {
      for (const listener of this.listeners) listener()
    }
  }

  const text = fs.readFileSync(file, "utf8")
  const lines = text.split(/\r?\n/)
  const createdTypes = []
  const editor = {
    document: {
      uri: { fsPath: file, scheme: "file" },
      fileName: file,
      lineCount: lines.length,
      getText: () => text,
      lineAt: (index) => ({ text: lines[index] ?? "" }),
    },
    setDecorations(type, options) {
      decorations.set(type.key, options)
    },
  }

  const statusBar = {
    text: "",
    tooltip: "",
    shown: false,
    show() {
      this.shown = true
    },
    hide() {
      this.shown = false
    },
  }

  let treeProvider
  const vscode = {
    Position,
    Range,
    MarkdownString,
    EventEmitter,
    Uri: { file: (fsPath) => ({ fsPath, scheme: "file" }) },
    ThemeColor: class {
      constructor(id) {
        this.id = id
      }
    },
    ThemeIcon: class {
      constructor(id) {
        this.id = id
      }
    },
    TreeItem: class {
      constructor(label, collapsibleState) {
        this.label = label
        this.collapsibleState = collapsibleState
      }
    },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    DecorationRangeBehavior: { ClosedClosed: 1 },
    StatusBarAlignment: { Left: 1, Right: 2 },
    window: {
      activeTextEditor: editor,
      createTextEditorDecorationType: (options = {}) => {
        const key = decorations.size + Math.random()
        createdTypes.push({ key, options })
        return { key, dispose() {} }
      },
      createStatusBarItem: () => statusBar,
      registerTreeDataProvider: (id, provider) => {
        treeProvider = provider
        return { dispose() {} }
      },
      showInformationMessage: async () => undefined,
      onDidChangeActiveTextEditor: () => ({ dispose() {} }),
    },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: ROOT } }],
      getWorkspaceFolder: () => ({ uri: { fsPath: ROOT } }),
      getConfiguration: () => ({ get: (key, fallback) => config[key] ?? fallback }),
      onDidChangeTextDocument: () => ({ dispose() {} }),
      onDidSaveTextDocument: () => ({ dispose() {} }),
      onDidChangeConfiguration: () => ({ dispose() {} }),
    },
    commands: {
      registerCommand: (id, handler) => {
        commands.set(id, handler)
        return { dispose() {} }
      },
    },
    env: { clipboard: { writeText: async (value) => (clipboard.text = value) } },
  }

  return { vscode, decorations, commands, clipboard, editor, statusBar, createdTypes, provider: () => treeProvider }
}

/** Every label the extension rendered, with the padding turned back into plain spaces. */
function labelsOf(decorations) {
  return [...decorations.values()]
    .flat()
    .map((option) => option.renderOptions?.before?.contentText ?? "")
    .map((text) => text.replace(/\u00a0/g, " ").trim())
}

async function runScenario({ name, file, expect, check }) {
  const fake = fakeVscode({ file: path.join(SRC, file) })
  const original = Module._load
  Module._load = function (request, parent, isMain) {
    if (request === "vscode") return fake.vscode
    return original.call(this, request, parent, isMain)
  }
  let extension
  try {
    extension = require(path.join(STAGE, "extension.js"))
  } finally {
    Module._load = original
  }
  assert.equal(typeof extension.activate, "function", "activate is exported")

  extension.activate({ subscriptions: [] })
  // Activation defers the first full pass; give it room to transpile and price.
  await new Promise((resolve) => setTimeout(resolve, 3000))

  const labels = labelsOf(fake.decorations)
  const options = [...fake.decorations.values()].flat()

  // The total sits on line 1 and says which module it is.
  const totalOption = options.find((option) => option.hoverMessage?.value?.includes("base cost"))
  assert.ok(totalOption, `${name}: no decoration carries the total`)
  assert.equal(totalOption.range.start.line, 0, `${name}: the total labels line 1`)
  assert.ok(
    totalOption.hoverMessage.value.includes(`${expect.cost.toFixed(2)} GB`),
    `${name}: total hover should mention ${expect.cost.toFixed(2)} GB`
  )
  assert.ok(labels.includes(`${expect.cost.toFixed(2)} GB`), `${name}: total label rendered`)

  // Every unannotated line gets a cell, so the code stays aligned.
  const fillers = labels.filter((label) => label === "").length
  assert.ok(fillers > 0, `${name}: expected filler cells, got none`)

  // The sidebar still lists the whole workspace when the open file is a library.
  const provider = fake.provider()
  const roots = provider.getChildren()
  assert.ok(roots.length > 20, `${name}: tree should list every entry script, got ${roots.length}`)

  // Status bar, then the copy command: its parts must add up to the total.
  assert.ok(fake.statusBar.text.includes(`${expect.cost.toFixed(2)} GB`), `${name}: status bar ${fake.statusBar.text}`)
  await fake.commands.get("bitburnerRam.copyReport")()
  const reportLines = fake.clipboard.text.split("\n")
  assert.equal(reportLines[0], `${expect.path}  ${expect.cost.toFixed(2)} GB`, `${name}: report header`)
  const sum = reportLines
    .slice(1)
    .map((line) => Number(line.trim().split(/\s+/)[0]))
    .reduce((total, value) => total + value, 0)
  assert.ok(Math.abs(sum - expect.cost) <= 0.05, `${name}: copied costs sum to ${sum.toFixed(2)}, total ${expect.cost}`)

  console.log(
    `ok  ${name}: ${expect.cost.toFixed(2)} GB on line 1, ${fillers} filler cells, report sums to ${sum.toFixed(2)} GB`
  )

  if (check) check({ fake, labels, provider, roots, createdTypes: fake.createdTypes })

  extension.deactivate()
  delete require.cache[path.join(STAGE, "extension.js")]

  return { fake, labels, provider, roots }
}

async function main() {
  if (!fs.existsSync(path.join(STAGE, "extension.js"))) {
    throw new Error(`run \`node build/ram/packageExtension.cjs\` first (no ${STAGE})`)
  }

  // Price through the CLI path first, so the extension is compared to the source of truth.
  const { buildServer, listSourceFiles } = require("./scripts.cjs")
  const { analyzeScripts } = require("./analyze.cjs")
  const scripts = buildServer(listSourceFiles(SRC), SRC)
  const costOf = (moduleName) =>
    analyzeScripts(scripts, { filter: moduleName, breakdown: true }).results.find((row) => row.filename === moduleName)

  const entryScript = costOf("stockTrader.js")
  const traderModule = entryScript.breakdown.modules.find((module) => module.filename === "libraries/stock/trader.js")
  assert.ok(traderModule && traderModule.subtree > 25, `trader.js should dominate, got ${traderModule?.subtree}`)

  /** Everything specific to an entry script: the import margin and the sidebar drill-down. */
  const checkEntry = ({ labels, provider, roots, createdTypes }) => {
    // Colours: green total, blue for both "what this import costs" and "what this line costs",
    // grey for references that cost nothing.
    const colors = createdTypes.map((type) => type.options.before?.color?.id ?? type.options.before?.color)
    const blue = colors.filter((color) => color === "charts.blue").length
    assert.equal(blue, 2, `imports and charges must both be blue, got ${JSON.stringify(colors)}`)
    assert.ok(colors.includes("charts.green"), "the total keeps its own colour")
    assert.ok(colors.includes("disabledForeground"), "references are grey")

    assert.ok(
      labels.includes(`${traderModule.subtree.toFixed(2)} GB`),
      `expected a ${traderModule.subtree.toFixed(2)} GB import label, got ${JSON.stringify(labels.slice(0, 8))}`
    )
    // A name is charged once, at its first reference — the full API cost, not a share.
    assert.ok(labels.includes("2.00 GB"), "getSymbols charges its full 2.00 GB, got " + JSON.stringify(labels))
    // Later references cost nothing and point at the charge instead.
    assert.ok(labels.includes("↳"), "later references are marked instead of priced")

    const stockRoot = roots.find((item) => item.row.filename === "stockTrader.js")
    assert.ok(stockRoot, "stockTrader.js is a tree root")
    const children = provider.getChildren(stockRoot)
    const traderNode = children.find(
      (child) => child.kind === "module" && child.module.filename === "libraries/stock/trader.js"
    )
    assert.ok(traderNode, "trader.js is a child of stockTrader")
    const traderItem = provider.getTreeItem(traderNode)
    assert.ok(
      traderItem.description.startsWith(`${traderModule.subtree.toFixed(2)} GB`),
      `trader node shows its subtree: ${traderItem.description}`
    )

    const symbolsNode = children.find((child) => child.kind === "name" && child.name.name === "getSymbols")
    assert.ok(symbolsNode, "getSymbols is charged in the entry script, not the library")
    const symbolsItem = provider.getTreeItem(symbolsNode)
    assert.ok(
      symbolsItem.description.startsWith("2.00 GB") && / \+\d+ refs?$/.test(symbolsItem.description),
      `getSymbols node shows the full cost and its reference count: ${symbolsItem.description}`
    )
    console.log(`ok  entry script: 2.00 GB at the first getSymbols, ↳ for the rest, ${children.length} tree children`)
  }

  await runScenario({ name: "entry script", file: "stockTrader.ts", expect: entryScript, check: checkEntry })

  // A library is not an entry script, but must still price on its own.
  const library = costOf("libraries/stock/trader.js")
  assert.ok(library && library.cost > 0, "trader.js prices as its own root")
  await runScenario({ name: "library", file: "libraries/stock/trader.ts", expect: library })

  console.log("\nextension checks passed")
}

main().catch((error) => {
  console.error(`\nFAILED: ${error.message}`)
  process.exitCode = 1
})
