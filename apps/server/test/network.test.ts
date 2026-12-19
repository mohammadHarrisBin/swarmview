import dgram from "node:dgram";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NetworkResponseSchema } from "@swarmview/protocol";
import { buildNetworkInfo, DISCOVERY_MESSAGE, DISCOVERY_REPLY_TYPE, getLanAddresses, startDiscoveryResponder } from "../src/network";
import { createSwarmServer, type SwarmServer } from "../src/server";

const servers: SwarmServer[] = [];
const dirs: string[] = [];
const sockets: dgram.Socket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) {
    try {
      socket.close();
    } catch {
      // already closed
    }
  }
  for (const server of servers.splice(0)) await server.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function startServer(): Promise<SwarmServer> {
  const dir = mkdtempSync(join(tmpdir(), "swarmview-net-test-"));
  dirs.push(dir);
  const server = createSwarmServer({ port: 0, persist: false, dataDir: dir, discoveryPort: 0, host: "127.0.0.1" });
  servers.push(server);
  await waitFor(() => server.port > 0 && server.discoveryPort > 0, 3000, "server and discovery listener");
  return server;
}

async function waitFor(check: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function discover(port: number, message: string, timeoutMs = 1500): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const socket = dgram.createSocket("udp4");
    sockets.push(socket);
    const timer = setTimeout(() => resolve(null), timeoutMs);
    socket.on("message", (msg) => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(msg.toString("utf8")) as Record<string, unknown>);
      } catch {
        resolve(null);
      }
    });
    socket.send(Buffer.from(message, "utf8"), port, "127.0.0.1");
  });
}

describe("network info", () => {
  it("lists only non-internal IPv4 addresses and skips link-local", () => {
    const fake = {
      lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
      wifi: [
        { address: "192.168.1.10", family: "IPv4", internal: false },
        { address: "fe80::1", family: "IPv6", internal: false },
      ],
      link: [{ address: "169.254.3.4", family: "IPv4", internal: false }],
    } as unknown as NodeJS.Dict<import("node:os").NetworkInterfaceInfo[]>;
    expect(getLanAddresses(fake)).toEqual(["192.168.1.10"]);
  });

  it("builds ws addresses from LAN addresses and port", () => {
    const info = buildNetworkInfo(8787, ["192.168.1.10", "10.0.0.5"], 47899);
    expect(NetworkResponseSchema.parse(info)).toEqual({
      ok: true,
      port: 8787,
      discoveryPort: 47899,
      addresses: ["192.168.1.10", "10.0.0.5"],
      wsUrls: ["ws://192.168.1.10:8787/stream", "ws://10.0.0.5:8787/stream"],
      primary: "ws://192.168.1.10:8787",
    });
    expect(buildNetworkInfo(8787, [], 47899).primary).toBeNull();
  });

  it("serves GET /network with the listening port", async () => {
    const server = await startServer();
    const response = await fetch(`http://127.0.0.1:${server.port}/network`);
    expect(response.status).toBe(200);
    const info = NetworkResponseSchema.parse(await response.json());
    expect(info.port).toBe(server.port);
    expect(info.ok).toBe(true);
    expect(info.wsUrls.every((url) => url.endsWith(`:${server.port}/stream`))).toBe(true);
  });
});

describe("UDP discovery responder", () => {
  it("answers SWARMVIEW_DISCOVER with the server port and ws URLs", async () => {
    const server = await startServer();
    const reply = await discover(server.discoveryPort, DISCOVERY_MESSAGE);
    expect(reply).not.toBeNull();
    expect(reply?.type).toBe(DISCOVERY_REPLY_TYPE);
    expect(reply?.port).toBe(server.port);
    const wsUrls = reply?.wsUrls as string[];
    expect(Array.isArray(wsUrls)).toBe(true);
    for (const url of wsUrls) expect(url).toBe(`ws://${new URL(url).hostname}:${server.port}/stream`);
  });

  it("ignores unrelated UDP messages", async () => {
    const server = await startServer();
    const reply = await discover(server.discoveryPort, "HELLO_THERE", 350);
    expect(reply).toBeNull();
  });

  it("can be started on its own with a fixed reply", async () => {
    const responder = startDiscoveryResponder({
      discoveryPort: 0,
      getReply: () => ({ port: 9999, wsUrls: ["ws://192.168.1.50:9999/stream"] }),
    });
    await waitFor(() => responder.port > 0, 2000, "responder bind");
    const reply = await discover(responder.port, DISCOVERY_MESSAGE);
    expect(reply).toMatchObject({ type: DISCOVERY_REPLY_TYPE, port: 9999, wsUrls: ["ws://192.168.1.50:9999/stream"] });
    await responder.close();
  });
});
