import { WebSocket } from "ws";
import type {
  AndroidDevice,
  BridgeAckMessage,
  BridgeExecuteMessage,
  BridgeStateMessage,
} from "@swarmview/protocol";
import type { BridgeTransport } from "./executor";

interface PendingAck {
  resolve: (ack: BridgeAckMessage | null) => void;
}

/**
 * Tracks connected Android overlay bridges, forwards executor actions to the
 * device, and resolves BRIDGE_ACK responses. The bridge is a dumb transport:
 * every device re-validates role=executor, dryRun=false, killSwitch=false and
 * its own local gesture mutex before dispatching anything.
 */
export class BridgeHub implements BridgeTransport {
  private readonly sockets = new Set<WebSocket>();
  private readonly lastSeen = new WeakMap<WebSocket, number>();
  private deviceInfo: AndroidDevice | null = null;
  private readonly pending = new Map<string, PendingAck>();

  isConnected(): boolean {
    for (const ws of this.sockets) {
      if (ws.readyState === WebSocket.OPEN) return true;
    }
    return false;
  }

  /** Records a sign of life from a bridge socket (hello, pong, targets, ack). */
  noteActivity(ws: WebSocket, nowMs: number = Date.now()): void {
    this.lastSeen.set(ws, nowMs);
  }

  /** True when a bridge socket has not shown any sign of life within timeoutMs. */
  isStale(ws: WebSocket, timeoutMs: number, nowMs: number = Date.now()): boolean {
    const seen = this.lastSeen.get(ws);
    if (seen === undefined) return false;
    return nowMs - seen > timeoutMs;
  }

  androidSockets(): WebSocket[] {
    return [...this.sockets];
  }

  socketCount(): number {
    return this.sockets.size;
  }

  /** True when the connected device has its local dry-run switch on. */
  deviceDryRun(): boolean {
    return this.deviceInfo?.deviceDryRun ?? this.deviceInfo?.dryRun ?? false;
  }

  device(): AndroidDevice | null {
    return this.deviceInfo;
  }

  attach(ws: WebSocket): void {
    this.sockets.add(ws);
    this.noteActivity(ws);
  }

  detach(ws: WebSocket): void {
    this.sockets.delete(ws);
    this.lastSeen.delete(ws);
    if (!this.isConnected()) {
      this.deviceInfo = null;
      this.failAllPending();
    }
  }

  handleHello(device: AndroidDevice): void {
    this.deviceInfo = device;
  }

  handleAck(ack: BridgeAckMessage): void {
    const pending = this.pending.get(ack.signalId);
    if (pending) pending.resolve(ack);
  }

  sendExecute(message: BridgeExecuteMessage): boolean {
    const raw = JSON.stringify(message);
    for (const ws of this.sockets) {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(raw);
          return true;
        } catch {
          // Try the next socket.
        }
      }
    }
    return false;
  }

  sendState(message: BridgeStateMessage): void {
    const raw = JSON.stringify(message);
    for (const ws of this.sockets) {
      if (ws.readyState === WebSocket.OPEN) ws.send(raw);
    }
  }

  sendTo(ws: WebSocket, value: unknown): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(value));
  }

  waitForAck(signalId: string, signal: AbortSignal, timeoutMs: number): Promise<BridgeAckMessage | null> {
    if (signal.aborted) return Promise.resolve(null);
    return new Promise<BridgeAckMessage | null>((resolve) => {
      let timer: NodeJS.Timeout | null = null;
      const finish = (ack: BridgeAckMessage | null) => {
        if (timer) clearTimeout(timer);
        timer = null;
        signal.removeEventListener("abort", onAbort);
        if (this.pending.get(signalId)?.resolve === finish) this.pending.delete(signalId);
        resolve(ack);
      };
      const onAbort = () => finish(null);
      timer = setTimeout(() => finish(null), timeoutMs);
      signal.addEventListener("abort", onAbort, { once: true });
      this.pending.set(signalId, { resolve: finish });
    });
  }

  private failAllPending(): void {
    for (const [signalId, pending] of [...this.pending]) {
      this.pending.delete(signalId);
      pending.resolve(null);
    }
  }

  closeAll(): void {
    this.failAllPending();
    this.sockets.clear();
    this.deviceInfo = null;
  }
}
