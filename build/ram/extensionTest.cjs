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

function fakeVscode({ file, config: overrides = {} }) {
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
    ...overrides,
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

  const createdTypes = []
  /** One editor per file, created on demand: switching is `current = editorFor(other)`. */
  const editors = new Map()
  /** A single diff tab when the fake is showing a diff view. */
  let diffTab
  const uriOf = (fsPath) => ({
    fsPath,
    scheme: "file",
    toString: () => `file:///${fsPath.replace(/\\/g, "/")}`,
  })
  function makeEditor(filePath) {
    let text = fs.readFileSync(filePath, "utf8")
    let lines = text.split(/\r?\n/)
    const editor = {
      document: {
        uri: uriOf(filePath),
        fileName: filePath,
        get lineCount() {
          return lines.length
        },
        getText: () => text,
        lineAt: (index) => ({ text: lines[index] ?? "" }),
      },
      setDecorations(type, options) {
        decorations.set(type.key, options)
      },
      /** Simulates typing: the buffer changes but the file on disk does not. */
      setText(next) {
        text = next
        lines = text.split(/\r?\n/)
      },
    }
    return editor
  }
  function editorFor(filePath) {
    let editor = editors.get(filePath)
    if (!editor) {
      editor = makeEditor(filePath)
      editors.set(filePath, editor)
    }
    return editor
  }
  const editor = editorFor(file)
  let current = editor
  let activeListener
  let textListener
  let saveListener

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
    Uri: { file: (fsPath) => uriOf(fsPath) },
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
      get activeTextEditor() {
        return current
      },
      get tabGroups() {
        return { all: diffTab ? [diffTab] : [], activeTabGroup: { activeTab: diffTab?.tabs[0] } }
      },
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
      onDidChangeActiveTextEditor: (listener) => {
        activeListener = listener
        return { dispose() {} }
      },
    },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: ROOT } }],
      getWorkspaceFolder: () => ({ uri: { fsPath: ROOT } }),
      getConfiguration: () => ({ get: (key, fallback) => config[key] ?? fallback }),
      onDidChangeTextDocument: (listener) => {
        textListener = listener
        return { dispose() {} }
      },
      onDidSaveTextDocument: (listener) => {
        saveListener = listener
        return { dispose() {} }
      },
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

  return {
    vscode,
    decorations,
    commands,
    clipboard,
    editor,
    statusBar,
    createdTypes,
    provider: () => treeProvider,
    /** Switch the fake editor, as clicking a tab does. Returns how long the extension blocked. */
    switchTo(filePath) {
      current = editorFor(filePath)
      decorations.clear()
      const start = process.hrtime.bigint()
      activeListener?.()
      return Number(process.hrtime.bigint() - start) / 1e6
    },
    /** Type into the active editor without saving. */
    editActive(text) {
      current.setText(text)
      textListener?.({ document: current.document })
    },
    /** Save the active editor. */
    save() {
      saveListener?.(current.document)
    },
    /** Show `filePath` as one side of a diff tab, as opening a change does. */
    showDiff(filePath) {
      diffTab = { tabs: [{ input: { original: uriOf(filePath), modified: uriOf(filePath) } }] }
    },
    hideDiff() {
      diffTab = undefined
    },
  }
}
/** Every label the extension rendered, with the padding turned back into plain spaces. */
function labelsOf(decorations) {
  return [...decorations.values()]
    .flat()
    .map((option) => option.renderOptions?.before?.contentText ?? option.renderOptions?.after?.contentText ?? "")
    .map((text) => text.replace(/\u00a0/g, " ").trim())
}

async function runScenario({ name, file, expect, check, config }) {
  const fake = fakeVscode({ file: path.join(SRC, file), config })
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
  if ((config?.columnPlacement ?? "start") === "start") {
    assert.ok(fillers > 0, `${name}: expected filler cells, got none`)
  } else {
    assert.equal(fillers, 0, `${name}: a trailing column needs no filler cells`)
  }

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

/**
 * Switching files must cost nothing: prices are cached per module and an editor switch changes no
 * text, so the margin is repainted inside the event handler instead of after a debounce plus a
 * fresh analysis of the file being opened.
 */
async function switchScenario({ costOf }) {
  const trader = path.join(SRC, "libraries/stock/trader.ts")
  const ui = path.join(SRC, "libraries/scriptLogUi.ts")
  const fake = fakeVscode({ file: trader })
  const calls = []
  const analyzePath = path.join(STAGE, "ram", "analyze.cjs")
  const realAnalyze = require(analyzePath)
  const shim = {
    ...realAnalyze,
    analyzeScripts(scripts, options = {}) {
      calls.push(options.only?.[0] ?? options.filter ?? `all ${scripts.size}`)
      return realAnalyze.analyzeScripts(scripts, options)
    },
  }
  const original = Module._load
  Module._load = function (request, parent, isMain) {
    if (request === "vscode") return fake.vscode
    if (request === "./ram/analyze.cjs") return shim
    return original.call(this, request, parent, isMain)
  }
  let extension
  try {
    extension = require(path.join(STAGE, "extension.js"))
  } finally {
    Module._load = original
  }
  extension.activate({ subscriptions: [] })

  // Activation defers the first full pass; wait for the margin to appear.
  const deadline = Date.now() + 60000
  while (![...fake.decorations.values()].some((options) => options.length > 0) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  const firstPass = calls.length
  assert.ok(firstPass > 0, "the first pass should price the workspace")

  const traderCost = `${costOf("libraries/stock/trader.js").cost.toFixed(2)} GB`
  const uiCost = `${costOf("libraries/scriptLogUi.js").cost.toFixed(2)} GB`

  // A file never opened before has to be priced once.
  calls.length = 0
  const cold = fake.switchTo(ui)
  assert.deepEqual(calls, ["libraries/scriptLogUi.js"], `an unseen file is priced once, got ${calls.join(",")}`)
  assert.ok(labelsOf(fake.decorations).includes(uiCost), "the new file's total is painted")

  // Going back is a cache hit: no analysis, no debounce, painted in the same tick.
  calls.length = 0
  const warm = fake.switchTo(trader)
  assert.deepEqual(calls, [], `switching back must not re-price, got ${calls.join(",")}`)
  assert.ok(labelsOf(fake.decorations).includes(traderCost), "the returning file's total is painted")
  assert.ok(warm < 50, `switching back must be instant, took ${warm.toFixed(1)} ms`)
  console.log(
    `ok  switching: ${cold.toFixed(1)} ms to price an unseen file, ${warm.toFixed(2)} ms to return (no price)`
  )

  // A save that changes nothing must not re-cost the workspace.
  calls.length = 0
  fake.save()
  await new Promise((resolve) => setTimeout(resolve, 2200))
  assert.deepEqual(calls, [], `a no-op save must not re-price anything, got ${calls.join(",")}`)
  console.log("ok  no-op save: nothing re-priced")

  // An edit invalidates that file only, not the workspace.
  calls.length = 0
  fake.editActive(fs.readFileSync(trader, "utf8") + "\n// touched\n")
  await new Promise((resolve) => setTimeout(resolve, 500))
  assert.deepEqual(calls, ["libraries/stock/trader.js"], `an edit re-prices only that file, got ${calls.join(",")}`)
  console.log("ok  edit: re-prices the edited file only")

  // A diff view draws its removed lines itself, so the column cannot pad them: leave the margin
  // clean instead of shifting the code sideways between the old and new sides.
  calls.length = 0
  fake.showDiff(trader)
  fake.switchTo(trader)
  assert.deepEqual(calls, [], `a diff view must not be priced, got ${calls.join(",")}`)
  assert.deepEqual(labelsOf(fake.decorations), [], "a diff view must not get a margin column")
  fake.hideDiff()
  console.log("ok  diff view: margin left clean")

  extension.deactivate()
  delete require.cache[path.join(STAGE, "extension.js")]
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

  // The optional placement appends the number, so nothing shifts. It is the only mode that stays
  // aligned in an inline edit preview, where the removed rows are not document lines — at the cost of
  // losing the left column.
  await runScenario({
    name: "trailing numbers",
    file: "libraries/stock/trader.ts",
    expect: library,
    config: { columnPlacement: "end" },
    check: ({ labels, fake }) => {
      const options = [...fake.decorations.values()].flat()
      assert.ok(options.length > 0, "trailing placement should still annotate")
      assert.ok(labels.includes(`${library.cost.toFixed(2)} GB`), "total is appended too")
      assert.ok(
        options.every((option) => option.renderOptions?.before === undefined),
        "nothing is inserted before the code"
      )
      assert.ok(
        options.every((option) => option.renderOptions?.after?.contentText !== undefined),
        "every label sits after the line"
      )
      assert.equal(labels.filter((label) => label === "").length, 0, "no filler cells are needed")
      const sample = options
        .slice(0, 3)
        .map(
          (option) =>
            `line ${option.range.start.line + 1} col ${option.range.start.character}: ${option.renderOptions.after.contentText}`
        )
        .join(", ")
      console.log(`      ${sample}`)
    },
  })

  await switchScenario({ costOf })

  console.log("\nextension checks passed")
}

main().catch((error) => {
  console.error(`\nFAILED: ${error.message}`)
  process.exitCode = 1
})
