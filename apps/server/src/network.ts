import dgram from "node:dgram";
import os from "node:os";
import { DISCOVERY_PORT, WS_PATH, type NetworkResponse } from "@swarmview/protocol";

export { DISCOVERY_PORT };
export const DISCOVERY_MESSAGE = "SWARMVIEW_DISCOVER";
export const DISCOVERY_REPLY_TYPE = "SWARMVIEW_DISCOVER_REPLY";

/** Virtual adapters (hypervisor, container, VPN) that a phone on the Wi-Fi cannot reach. */
const VIRTUAL_INTERFACE = /(vethernet|wsl|hyper-v|virtualbox|vmware|docker|tailscale|zerotier|bluetooth|npcap|loopback)/i;

/** Private Wi-Fi/Ethernet ranges first: 192.168.x.x, then 10.x, then 172.16-31.x, then others. */
function rangeRank(ip: string): number {
  if (ip.startsWith("192.168.")) return 0;
  if (ip.startsWith("10.")) return 1;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return 2;
  return 3;
}

/** Sort addresses so the most likely phone-reachable one is first; same /24 as preferHost wins. */
export function sortAddresses(addresses: string[], preferHost?: string): string[] {
  const prefix = preferHost?.includes(".") ? preferHost.split(".").slice(0, 3).join(".") : null;
  return [...addresses].sort((a, b) => {
    const sameA = prefix && a.startsWith(`${prefix}.`) ? 0 : 1;
    const sameB = prefix && b.startsWith(`${prefix}.`) ? 0 : 1;
    if (sameA !== sameB) return sameA - sameB;
    return rangeRank(a) - rangeRank(b);
  });
}

/** Non-internal IPv4 addresses of this machine (LAN Wi-Fi/Ethernet), link-local skipped. */
export function getLanAddresses(interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()): string[] {
  const out: string[] = [];
  for (const [name, list] of Object.entries(interfaces)) {
    if (VIRTUAL_INTERFACE.test(name)) continue;
    for (const info of list ?? []) {
      if (info.family !== "IPv4" || info.internal) continue;
      if (info.address.startsWith("169.254.")) continue;
      if (!out.includes(info.address)) out.push(info.address);
    }
  }
  return sortAddresses(out);
}

/** Addresses and WebSocket URLs a phone on the same Wi-Fi can use to reach this server. */
export function buildNetworkInfo(
  port: number,
  addresses: string[] = getLanAddresses(),
  discoveryPort: number = DISCOVERY_PORT,
  preferHost?: string,
): NetworkResponse {
  const ordered = sortAddresses(addresses, preferHost);
  const wsUrls = ordered.map((address) => `ws://${address}:${port}${WS_PATH}`);
  return {
    ok: true,
    port,
    discoveryPort,
    addresses: ordered,
    wsUrls,
    primary: ordered[0] ? `ws://${ordered[0]}:${port}` : null,
  };
}

export interface DiscoveryReply {
  port: number;
  wsUrls: string[];
}

export interface DiscoveryResponder {
  /** Bound UDP port, or 0 when the socket could not bind. */
  readonly port: number;
  close(): Promise<void>;
}

/**
 * UDP discovery responder. The Android app broadcasts DISCOVERY_MESSAGE on
 * DISCOVERY_PORT; this answers the sender with the WebSocket URLs of this
 * server. Errors (for example the port already in use) are logged and do not
 * stop the HTTP server.
 */
export function startDiscoveryResponder(options: {
  discoveryPort?: number;
  getReply: (senderAddress: string) => DiscoveryReply;
  onLog?: (msg: string, fields?: Record<string, unknown>) => void;
}): DiscoveryResponder {
  const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
  let boundPort = 0;
  let closed = false;

  socket.on("message", (msg, rinfo) => {
    if (msg.toString("utf8").trim() !== DISCOVERY_MESSAGE) return;
    try {
      const reply = options.getReply(rinfo.address);
      const payload = Buffer.from(
        JSON.stringify({
          type: DISCOVERY_REPLY_TYPE,
          name: os.hostname(),
          port: reply.port,
          wsUrls: reply.wsUrls,
        }),
        "utf8",
      );
      socket.send(payload, rinfo.port, rinfo.address);
      options.onLog?.("discovery_reply", { to: rinfo.address, port: reply.port });
    } catch (error) {
      options.onLog?.("discovery_reply_failed", { error: error instanceof Error ? error.message : String(error) });
    }
  });

  socket.on("error", (error) => {
    options.onLog?.("discovery_error", { error: error.message });
  });

  socket.on("listening", () => {
    try {
      boundPort = socket.address().port;
    } catch {
      boundPort = 0;
    }
    options.onLog?.("discovery_listening", { port: boundPort });
  });

  try {
    socket.bind(options.discoveryPort ?? DISCOVERY_PORT);
  } catch (error) {
    options.onLog?.("discovery_bind_failed", { error: error instanceof Error ? error.message : String(error) });
  }

  return {
    get port() {
      return boundPort;
    },
    close: () =>
      new Promise<void>((resolve) => {
        if (closed) {
          resolve();
          return;
        }
        closed = true;
        try {
          socket.close(() => resolve());
        } catch {
          resolve();
        }
      }),
  };
}
