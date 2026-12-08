import { calculateExp, calculateSkill } from "@game/PersonObjects/formulas/skill"
import { AugmentationName } from "@game/Augmentation/Enums"

export let runtime
export function bindRuntime(value) {
  runtime = value
}

export class BaseServer {
  constructor({ hostname, ip }) {
    Object.assign(this, {
      hostname,
      ip,
      hasAdminRights: false,
      serversOnNetwork: [],
      scripts: new Map(),
      messages: [],
      programs: [],
      ramUsed: 0,
      files: new Map(),
    })
  }
  static getIncludedKeys() {
    return []
  }
  updateRamUsed(value) {
    this.ramUsed = value
  }
  writeToTextFile(name, text) {
    this.files.set(name, text)
  }
}
export class Server extends BaseServer {}
export class HacknetServer extends BaseServer {}
export const constructorsForReviver = {}
// Upstream registers save types at module load; the headless crawl never serializes a save.
export function makeSerializable(tag, ctor) {
  constructorsForReviver[tag] = ctor
  return null
}

export const Player = {
  skills: { charisma: 0, intelligence: 0 },
  mults: { charisma_exp: 1 },
  augmentations: [],
  bitNodeN: 15,
  activeSourceFileLvl: () => 0,
  hasAugmentation: (name) => Player.augmentations.some((a) => a.name === name),
  hasTorRouter: () => true,
  getHomeComputer: () => runtime.server("home"),
  getCurrentServer: () => runtime.server("home"),
  gainCharismaExp(xp) {
    this.exp += xp
    this.skills.charisma = calculateSkill(this.exp)
  },
}
const labUnlocks = [
  AugmentationName.TheBrokenWings,
  AugmentationName.TheBoots,
  AugmentationName.TheHammer,
  AugmentationName.TheStaff,
  AugmentationName.TheRedPill,
  AugmentationName.TheLaw,
  AugmentationName.TheSword,
]
export function startPlayer(charisma, tier = 0) {
  Player.augmentations = labUnlocks.slice(0, tier).map((name) => ({ name, level: 1 }))
  Player.exp = calculateExp(charisma)
  Player.skills.charisma = charisma
}
export const getBitNodeMultipliers = () => ({ DarknetLabyrinthRewardsTheRedPill: true })
export const canAccessBitNodeFeature = (n) => n === 15
export const getTorRouter = () => {}
export const findRunningScriptByPid = (pid) => runtime.alive(pid)
export const killServerScripts = (server, reason) => runtime.stopHost(server.hostname, reason)
export const exceptionAlert = (error) => {
  throw error
}
export const errorMessage = (_ctx, message) => new Error(message)
export const helpers = {
  string: (_ctx, _name, s) => String(s),
  number: (_ctx, _name, n) => Number(n),
  integer: (_ctx, _name, n) => Math.trunc(n),
  positiveInteger: (_ctx, _name, n) => Math.max(1, Math.trunc(n)),
  boolean: (_ctx, _name, v) => Boolean(v),
  errorMessage,
  log() {},
  getServer: (_ctx, host) => [runtime.server(host), host],
  returnServerID: (s, { returnByIP }) => (returnByIP ? s.ip : s.hostname),
  netscriptDelay: (ctx, ms) => runtime.sleep(ctx.workerScript.pid, ms),
}
export const formatNumber = String,
  formatRam = String
export const resolveTextFilePath = (s) => s,
  resolveCacheFilePath = (s) => (s.endsWith(".cache") ? s : null)
export const oneInvalidCharacter = String.raw`[/*?\[\]!\\~|#"'\s]`
export const Settings = { Locale: "en-US", MaxPortCapacity: 50 }
export const NetscriptPorts = new Map()
export function shuffle(items) {
  const result = items.slice()
  for (let i = 0; i < result.length; i++) {
    const j = i + Math.floor(Math.random() * (result.length - i))
    ;[result[i], result[j]] = [result[j], result[i]]
  }
  return result
}
export const getFriendlyType = (v) => typeof v
export class TypeAssertionError extends Error {}
export function assertFiniteNumber(n) {
  if (!Number.isFinite(n)) throw Error("Expected finite number")
}
export function assertNonNullish(n) {
  if (n == null) throw Error("Unexpected null")
}
export function assertArray(v) {
  if (!Array.isArray(v)) throw Error("Expected array")
}
export const addCacheToServer = (s, _phish, prefix = "stash") => {
  const name = `${prefix}_${Math.floor(Math.random() * 1000)}.cache`
  if (!s.caches.includes(name)) s.caches.push(name)
}
export const getRewardFromCache = () => ({
  success: true,
  message: "Cache opened; economy not simulated",
  karmaLoss: 0,
})
function unsupported() {
  throw Error("Outside the headless crawl profile")
}
export const handleStormSeed = unsupported,
  handlePhishingAttack = unsupported,
  getPhishingAttackSpeed = unsupported,
  getStockFromSymbol = unsupported,
  Terminal = { print: unsupported, connectToServer: unsupported },
  Reviver = unsupported,
  Replacer = unsupported,
  assertObject = unsupported
