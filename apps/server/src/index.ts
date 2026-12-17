import "dotenv/config";
import { loadConfig } from "./config";
import { createSwarmServer } from "./server";

const config = loadConfig();
const server = createSwarmServer({
  port: config.port,
  host: config.host,
  dryRun: config.dryRun,
  allowDevEmit: config.allowDevEmit,
  runId: config.runId,
  dataDir: config.dataDir,
  llm: config.llm,
  symbol: config.symbol,
  simulateFeed: config.simulateFeed,
});

console.log(`[swarmview] stream: ws://localhost:${config.port}/stream`);
console.log(`[swarmview] health: http://localhost:${config.port}/health`);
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
