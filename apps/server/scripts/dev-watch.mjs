/**
 * Debounced dev watcher for the server.
 *
 * `tsx watch` restarts on the first file event, so a burst of editor writes
 * (format + save) or a Save Job click can hit a half-started server. This
 * watcher waits until src/ has been quiet for DEBOUNCE_MS before restarting.
 */
import { spawn } from "node:child_process";
import { watch } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const cli = join(root, "node_modules", "tsx", "dist", "cli.mjs");
const srcDir = join(root, "src");
const DEBOUNCE_MS = 900;

let child = null;
let restartTimer = null;
let pendingRestart = false;
let stopping = false;

function start() {
  if (stopping) return;
  child = spawn(process.execPath, [cli, "src/index.ts"], {
    cwd: root,
    stdio: "inherit",
    env: process.env,
  });
  child.on("exit", (code, signal) => {
    if (stopping) return;
    if (pendingRestart) {
      pendingRestart = false;
      start();
      return;
    }
    if (signal) return;
    process.exitCode = code ?? 0;
  });
}

function restart() {
  restartTimer = null;
  if (stopping) return;
  if (!child || child.exitCode !== null) {
    pendingRestart = false;
    start();
    return;
  }
  pendingRestart = true;
  try {
    child.kill("SIGTERM");
  } catch {
    pendingRestart = false;
    start();
  }
}

function scheduleRestart() {
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = setTimeout(restart, DEBOUNCE_MS);
}

start();

watch(srcDir, { recursive: true }, (_event, filename) => {
  if (filename && filename.endsWith(".test.ts")) return;
  scheduleRestart();
});

function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  if (restartTimer) clearTimeout(restartTimer);
  if (!child || child.exitCode !== null) process.exit(0);
  child.once("exit", () => process.exit(0));
  try {
    child.kill("SIGTERM");
  } catch {
    process.exit(0);
  }
  setTimeout(() => process.exit(0), 2500).unref?.();
  void signal;
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
