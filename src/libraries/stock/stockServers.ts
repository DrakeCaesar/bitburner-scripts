/**
 * Which servers belong to which stock, and how much each stock moves. Plain data with no `ns` calls,
 * so the batcher can import it without paying for the trader's stock API.
 */

/**
 * Hostnames whose organisation owns each stock (bitburner-src Server/data/servers.ts and
 * SpecialServers.ts). Watchdog Security has no server.
 */
export const STOCK_SERVERS: Record<string, readonly string[]> = {
  ECP: ["ecorp"],
  MGCP: ["megacorp"],
  BLD: ["blade"],
  CLRK: ["clarkinc"],
  OMTK: ["omnitek"],
  FSIG: ["4sigma"],
  KGI: ["kuai-gong"],
  FLCM: ["fulcrumtech", "fulcrumassets"],
  STM: ["stormtech"],
  DCOMM: ["defcomm"],
  HLS: ["helios"],
  VITA: ["vitalife"],
  ICRS: ["icarus"],
  UNV: ["univ-energy"],
  AERO: ["aerocorp"],
  OMN: ["omnia"],
  SLRS: ["solaris"],
  GPH: ["global-pharm"],
  NVMD: ["nova-med"],
  LXO: ["lexo-corp"],
  RHOC: ["rho-construction"],
  APHE: ["alpha-ent"],
  SYSC: ["syscore"],
  CTK: ["computek"],
  NTLK: ["netlink"],
  OMGA: ["omega-net"],
  FNS: ["foodnstuff"],
  SGC: ["sigma-cosmetics"],
  JGN: ["joesguns"],
  CTYS: ["catalyst"],
  MDYN: ["microdyne"],
  TITN: ["titan-labs"],
}

/**
 * Volatility per stock in percent per update: the midpoint of the range the game draws it from once,
 * at market start (bitburner-src StockMarket/data/InitStockMetadata.ts). A forecast pinned at one end
 * earns in proportion to this, so it is what a pinned company is worth to the trader.
 */
export const STOCK_VOLATILITY_MID: Record<string, number> = {
  ECP: 0.45,
  MGCP: 0.45,
  BLD: 0.75,
  CLRK: 0.7,
  OMTK: 0.65,
  FSIG: 1.05,
  KGI: 0.8,
  FLCM: 1.25,
  STM: 0.85,
  DCOMM: 0.65,
  HLS: 0.6,
  VITA: 0.75,
  ICRS: 0.65,
  UNV: 0.55,
  AERO: 0.6,
  OMN: 0.7,
  SLRS: 0.75,
  GPH: 0.6,
  NVMD: 0.75,
  LXO: 1.25,
  RHOC: 0.6,
  APHE: 1.9,
  SYSC: 1.6,
  CTK: 0.9,
  NTLK: 3,
  OMGA: 1,
  FNS: 0.75,
  SGC: 1.875,
  JGN: 2.75,
  CTYS: 1.475,
  MDYN: 0.75,
  TITN: 0.6,
}

const HOST_SYMBOLS: Record<string, string> = {}
for (const [symbol, hosts] of Object.entries(STOCK_SERVERS)) for (const host of hosts) HOST_SYMBOLS[host] = symbol

/** The stock a server's organisation trades as, or undefined when it has none. */
export function stockSymbolOfHost(host: string): string | undefined {
  return HOST_SYMBOLS[host]
}
