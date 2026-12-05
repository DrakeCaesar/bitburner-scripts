/**
 * Packages `vscode-extension/` into `dist/bitburner-ram-<version>.vsix`.
 *
 * No `vsce`: the archive is a ZIP with the layout the editor expects (`extension/` + manifest + the
 * content-types stub), and the only dependencies are the pure-JS ones the RAM core needs —
 * `typescript` for the transform, `acorn` and `acorn-walk` for the attribution. `core.cjs` is
 * already self-contained because esbuild bundled the game's sources into it at build time.
 */
const fs = require("node:fs")
const path = require("node:path")
const { bundleRamCore } = require("./bundle.cjs")
const { createZip } = require("./zip.cjs")

const ROOT = path.join(__dirname, "..", "..")
const EXTENSION = path.join(ROOT, "vscode-extension")
const STAGE = path.join(ROOT, "dist", "extension")
const RAM = path.join(__dirname)

const CONTENT_TYPES = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="vsixmanifest" ContentType="text/xml" />
  <Default Extension="json" ContentType="application/json" />
  <Default Extension="js" ContentType="application/javascript" />
  <Default Extension="md" ContentType="text/markdown" />
</Types>
`

function manifest(pkg) {
  return `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Language="en-US" Id="${pkg.name}" Version="${pkg.version}" Publisher="${pkg.publisher}" />
    <DisplayName>${pkg.displayName}</DisplayName>
    <Description xml:space="preserve">${pkg.description}</Description>
    <Tags>bitburner,ram</Tags>
    <Categories>Other</Categories>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="^1.80.0" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.LocalizedLanguages" Value="" />
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
  </Assets>
</PackageManifest>
`
}

/** Copy a dependency's entry point plus a stub package.json, so `require` resolves it. */
function copyDependency(name, files) {
  const source = path.join(ROOT, "node_modules", name)
  const target = path.join(STAGE, "node_modules", name)
  for (const file of files) {
    const from = path.join(source, file)
    const to = path.join(target, file)
    if (!fs.existsSync(from)) throw new Error(`missing dependency file: ${from}`)
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.copyFileSync(from, to)
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(source, "package.json"), "utf8"))
  fs.writeFileSync(
    path.join(target, "package.json"),
    JSON.stringify({ name: pkg.name, version: pkg.version, main: files.find((file) => file.endsWith(".js")) }, null, 2)
  )
}

/** Every file under `dir`, as forward-slash names relative to it. */
function walk(dir, prefix = "", out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) walk(path.join(dir, entry.name), relative, out)
    else out.push(relative)
  }
  return out
}

async function packageExtension() {
  const pkg = JSON.parse(fs.readFileSync(path.join(EXTENSION, "package.json"), "utf8"))

  await bundleRamCore()

  fs.rmSync(STAGE, { recursive: true, force: true })
  fs.mkdirSync(STAGE, { recursive: true })

  // The extension itself.
  for (const file of ["package.json", "extension.js", "README.md"]) {
    const from = path.join(EXTENSION, file)
    if (fs.existsSync(from)) fs.copyFileSync(from, path.join(STAGE, file))
  }

  // The shared RAM modules, so the extension and `pnpm ram` run the same code.
  fs.mkdirSync(path.join(STAGE, "ram"), { recursive: true })
  for (const file of ["core.cjs", "scripts.cjs", "analyze.cjs", "attribute.cjs"]) {
    fs.copyFileSync(path.join(RAM, file), path.join(STAGE, "ram", file))
  }

  copyDependency("typescript", ["lib/typescript.js"])
  copyDependency("acorn", ["dist/acorn.js"])
  copyDependency("acorn-walk", ["dist/walk.js"])

  const entries = [
    { name: "extension.vsixmanifest", data: Buffer.from(manifest(pkg), "utf8") },
    { name: "[Content_Types].xml", data: Buffer.from(CONTENT_TYPES, "utf8") },
    ...walk(STAGE).map((name) => ({ name: `extension/${name}`, data: fs.readFileSync(path.join(STAGE, name)) })),
  ]

  const out = path.join(ROOT, "dist", `bitburner-ram-${pkg.version}.vsix`)
  fs.writeFileSync(out, createZip(entries))
  const size = (fs.statSync(out).size / (1024 * 1024)).toFixed(1)
  return { out, stage: STAGE, size, files: entries.length }
}

module.exports = { packageExtension, STAGE }

if (require.main === module) {
  packageExtension().then((result) => {
    console.log(`packaged ${result.out} (${result.size} MB, ${result.files} files)`)
  })
}
