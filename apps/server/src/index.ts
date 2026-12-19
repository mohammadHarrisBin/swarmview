import "dotenv/config";
import net from "node:net";
import { loadConfig } from "./config";
import { ensureMainMt5TradingJob } from "./automation";
import { buildNetworkInfo, DISCOVERY_PORT } from "./network";
import { createSwarmServer, SERVER_VERSION } from "./server";

interface ExistingHealth {
  version?: string;
  startedAt?: string;
  pid?: number;
  runId?: string;
}

/** Reads /health from a server that may already be listening on this port. */
async function probeExistingServer(port: number): Promise<ExistingHealth | null> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: controller.signal });
      if (!res.ok) return null;
      const body = (await res.json()) as ExistingHealth;
      return body && typeof body === "object" ? body : {};
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

function printPortInUseBanner(port: number, existing: ExistingHealth | null): void {
  const lines = [
    "",
    "============================================================",
    `  [swarmview] PORT ${port} IS ALREADY IN USE — THIS SERVER DID NOT START`,
    "============================================================",
  ];
  if (existing) {
    lines.push(
      `  Another SwarmView server is already running on port ${port}:`,
      `    version:   ${existing.version ?? "unknown (old build)"}`,
      `    startedAt: ${existing.startedAt ?? "unknown (old build)"}`,
      `    pid:       ${existing.pid ?? "unknown"}`,
      `    runId:     ${existing.runId ?? "unknown"}`,
    );
    if (!existing.startedAt || !existing.pid) {
      lines.push(
        "  This is an OLD server build. It may be stuck or out of date.",
        "  Stop it and start the new server so the UI does not talk to a stale process.",
      );
    }
  } else {
    lines.push(
      `  Something else is using port ${port} (not a SwarmView server, or it is not answering /health).`,
      "  Stop that program, or start SwarmView on another port: PORT=8788 pnpm --filter server start",
    );
  }
  lines.push(
    "  How to stop the old server:",
    "    - Press Ctrl+C in the terminal window where it is running, or",
    existing?.pid
      ? `    - Windows: taskkill /PID ${existing.pid} /F`
      : "    - Windows: find the PID with  netstat -ano | findstr :" + port + "  then  taskkill /PID <pid> /F",
    "  Then start the server again.",
    "============================================================",
    "",
  );
  console.error(lines.join("\n"));
}

/** Raw TCP check so Windows dual-bind (127.0.0.1 vs 0.0.0.0) never lets a stale server hide. */
function probeTcpPort(host: string, port: number, timeoutMs = 600): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let done = false;
    const finish = (open: boolean) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

async function isPortOccupied(port: number): Promise<boolean> {
  const [v4, v6] = await Promise.all([
    probeTcpPort("127.0.0.1", port),
    probeTcpPort("::1", port),
  ]);
  return v4 || v6;
}

const config = loadConfig();

// Preflight: refuse to start when the port is already taken on localhost/IPv6,
// and say clearly which process is holding it instead of half-binding.
const [occupied, existing] = await Promise.all([
  isPortOccupied(config.port),
  probeExistingServer(config.port),
]);
if (occupied || existing) {
  printPortInUseBanner(config.port, existing);
  process.exit(1);
}

ensureMainMt5TradingJob(config.dataDir);

const server = createSwarmServer({
  port: config.port,
  host: config.host,
  dryRun: config.dryRun,
  paused: true,
  allowDevEmit: config.allowDevEmit,
  runId: config.runId,
  dataDir: config.dataDir,
  llm: config.llm,
  symbol: config.symbol,
  simulateFeed: config.simulateFeed,
  onListenError: () => {
    void probeExistingServer(config.port).then((info) => {
      printPortInUseBanner(config.port, info);
      process.exit(1);
    });
  },
});

const networkInfo = buildNetworkInfo(config.port);
console.log(`[swarmview] server v${SERVER_VERSION} · startedAt ${server.state.startedAt} · PID ${process.pid}`);
console.log(`[swarmview] stream: ws://localhost:${config.port}/stream`);
console.log(`[swarmview] phone: ${networkInfo.primary ?? `ws://10.0.2.2:${config.port} (emulator)`} · discovery UDP ${DISCOVERY_PORT}`);
console.log(`[swarmview] health: http://localhost:${config.port}/health · status page: http://localhost:${config.port}/status`);
console.log(`[swarmview] DRY_RUN=${config.dryRun} · analyst=${config.llm.apiKey && config.llm.model ? `llm:${config.llm.model}` : "heuristic"}`);

let closing = false;
async function shutdown(signal: string): Promise<void> {
  if (closing) return;
  closing = true;
  console.log(`[swarmview] ${signal} received, shutting down`);
  await server.close();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
