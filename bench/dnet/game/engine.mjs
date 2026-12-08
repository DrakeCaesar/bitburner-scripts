import { populateDarknet } from "@game/DarkNet/controllers/NetworkGenerator"
import { processDarknet } from "@game/DarkNet/controllers/NetworkMovement"
import { getLabMaze, getLabyrinthDetails } from "@game/DarkNet/effects/labyrinth"
import { calculateAuthenticationTime } from "@game/DarkNet/effects/effects"
import { DarknetState, prestigeDarknetState, triggerNextUpdate } from "@game/DarkNet/models/DarknetState"
import { NetscriptDarknet } from "@game/NetscriptFunctions/Darknet"
import { checkDarknetServer } from "@game/DarkNet/effects/offlineServerHandling"
import { PortHandle } from "@game/NetscriptPort"
import { GetServer, AddToAllServers, connectServers, prestigeAllServers, GetAllServers } from "@game/Server/AllServers"
import { CONSTANTS } from "@game/Constants"
import { NET_WIDTH } from "@game/DarkNet/Enums"
import { bindRuntime, BaseServer, NetscriptPorts, Player, startPlayer } from "./host.mjs"

export const revision = __DNET_REVISION__
export const cycleMs = CONSTANTS.MilliPerCycle
export function startGame(runtime, charisma, tier) {
  bindRuntime({ ...runtime, server: GetServer })
  startPlayer(charisma, tier)
  NetscriptPorts.clear()
  prestigeAllServers()
  prestigeDarknetState(true)
  triggerNextUpdate()
  const home = new BaseServer({ hostname: "home", ip: "127.0.0.1" })
  AddToAllServers(home)
  populateDarknet()
  connectServers(home, GetServer("darkweb"))
  getLabMaze()
  return { lab: getLabyrinthDetails().name, rows: getLabyrinthDetails().depth, cols: NET_WIDTH }
}
export const tick = () => processDarknet(1)
export const migrationCharge = (host) => DarknetState.migrationInductionServers.get(host) ?? 0
export { GetServer as server, Player, calculateAuthenticationTime, PortHandle }
export const servers = () => GetAllServers(true)
const api = NetscriptDarknet()
export function apiFor(host, pid) {
  const ctx = { workerScript: { pid, hostname: host, scriptRef: { threads: 1 }, getServer: () => GetServer(host) } }
  const check = (target, exec) =>
    checkDarknetServer(ctx, target, {
      allowNonDarknet: true,
      requireSession: true,
      requireAdminRights: true,
      requireDirectConnection: exec,
      backdoorBypasses: exec,
    }).success
  // The frozen game uses curried Netscript handlers; newer revisions take ctx as their first argument.
  const curried = api.authenticate.length === 1
  return {
    dnet: Object.fromEntries(
      Object.entries(api).map(([name, fn]) => [name, curried ? fn(ctx) : (...args) => fn(ctx, ...args)])
    ),
    check,
  }
}
