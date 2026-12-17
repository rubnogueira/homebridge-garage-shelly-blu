import { setTimeout as sleep } from 'node:timers/promises';
import type { Log } from './config.ts';

export type StatusParams = Record<string, unknown>;

export interface ShellyEvents {
  onOpen(): void;
  onClose(): void;
  onNotify(method: string, params: StatusParams): void;
}

interface RpcMessage {
  id?: number;
  method?: string;
  params?: StatusParams;
  result?: unknown;
  error?: { code?: number; message?: string };
}

interface Pending {
  resolve: (result: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

const closeQuietly = (ws: WebSocket): void => {
  try {
    ws.close();
  } catch {
    // already closed
  }
};

/** Shelly Gen2+ local WebSocket RPC (ws://<host>/rpc) with reconnect and back-off. */
export class ShellyClient {
  connected = false;
  disconnectedSince = Date.now();

  private ws: WebSocket | null = null;
  private lastRx = 0; // last message received from the Shelly (ms)
  private reqId = 0;
  private readonly pending = new Map<number, Pending>();
  private backoff = 1000;
  private stopping = false;
  private flapping = false;
  private openedAt = 0;
  private pollFails = 0; // consecutive failed polls
  private stableTimer: NodeJS.Timeout | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private readonly src = `hb-garage-${Math.random().toString(16).slice(2, 8)}`;

  private readonly host: string;
  private readonly log: Log;
  private readonly events: ShellyEvents;

  constructor(host: string, log: Log, events: ShellyEvents) {
    this.host = host;
    this.log = log;
    this.events = events;
  }

  /** Did we hear from the Shelly recently? (a dead Wi-Fi link can look "connected") */
  linkFresh(ms = 5000): boolean {
    return this.connected && Date.now() - this.lastRx < ms;
  }

  /** A command during a short Wi-Fi drop waits for the reconnect instead of being lost. */
  async waitConnected(maxMs = 8000): Promise<boolean> {
    const until = Date.now() + maxMs;
    while (!this.connected && Date.now() < until) await sleep(200);
    return this.connected;
  }

  connect(): void {
    if (this.stopping) return;
    const url = `ws://${this.host}/rpc`;
    this.log.debug(`connecting to ${url}`);

    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch (e) {
      this.log.warn(`Cannot connect to ${url}: ${(e as Error).message}`);
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    const openTimeout = setTimeout(() => {
      if (!this.connected && this.ws === ws) {
        this.log.debug('connect timeout');
        closeQuietly(ws);
        this.onClose(ws);
      }
    }, 10000);

    ws.onopen = () => {
      clearTimeout(openTimeout);
      this.connected = true;
      this.lastRx = Date.now();
      this.openedAt = Date.now();
      // only reset the retry delay once the link has stayed up for a while
      clearTimeout(this.stableTimer);
      this.stableTimer = setTimeout(() => (this.backoff = 1000), 10000);
      if (!this.flapping) this.log.info(`Connected to Shelly at ${this.host}`);
      else this.log.debug(`reconnected to Shelly at ${this.host}`);
      setTimeout(() => {
        if (this.connected && this.flapping && Date.now() - this.openedAt >= 10000) {
          this.flapping = false;
          this.log.info('Shelly connection stable again');
        }
      }, 10500);
      this.events.onOpen();
    };
    ws.onmessage = (ev) => this.onMessage(ev.data);
    ws.onerror = (ev) => this.log.debug(`websocket error ${'message' in ev ? ev.message : ''}`);
    ws.onclose = () => {
      clearTimeout(openTimeout);
      this.onClose(ws);
    };
  }

  close(): void {
    this.stopping = true;
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.stableTimer);
    if (this.ws) closeQuietly(this.ws);
  }

  rpc(
    method: string,
    params: object = {},
    { timeoutMs = 8000, dropOnTimeout = false } = {},
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const ws = this.ws;
      if (!ws || !this.connected) {
        reject(new Error('not connected to Shelly'));
        return;
      }
      const id = ++this.reqId;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
        if (dropOnTimeout && this.ws) closeQuietly(this.ws);
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        ws.send(JSON.stringify({ id, src: this.src, method, params }));
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e as Error);
      }
    });
  }

  /** Call after a failed poll: nothing heard for a while means the Wi-Fi link is dead even if the socket looks open. */
  pollFailed(e: Error): void {
    this.pollFails++;
    this.log.debug(`poll failed (${this.pollFails}): ${e.message}`);
    if (this.pollFails >= 2 && !this.linkFresh(6000) && this.ws) {
      this.log.warn('Shelly stopped answering - reconnecting');
      this.pollFails = 0;
      const ws = this.ws;
      closeQuietly(ws);
      this.onClose(ws);
    }
  }

  private onMessage(data: unknown): void {
    this.lastRx = Date.now();
    this.pollFails = 0;
    let msg: RpcMessage;
    try {
      msg = JSON.parse(String(data)) as RpcMessage;
    } catch {
      return;
    }

    const p = msg.id === undefined ? undefined : this.pending.get(msg.id);
    if (p && msg.id !== undefined) {
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(msg.error.message || `error ${msg.error.code}`));
      else p.resolve(msg.result);
      return;
    }

    if (msg.method && msg.params) this.events.onNotify(msg.method, msg.params);
  }

  private onClose(ws: WebSocket): void {
    if (this.ws !== ws) return;
    const wasConnected = this.connected;
    this.ws = null;
    this.connected = false;
    this.disconnectedSince = Date.now();
    this.events.onClose();
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('disconnected'));
    }
    this.pending.clear();
    clearTimeout(this.stableTimer);
    if (this.stopping) return;

    const shortLived = wasConnected && Date.now() - this.openedAt < 10000;
    if (wasConnected && !shortLived) {
      this.flapping = false;
      this.log.warn(`Lost connection to Shelly at ${this.host}, reconnecting...`);
    } else if (shortLived && !this.flapping) {
      this.flapping = true;
      this.log.warn('Shelly connection is unstable (weak Wi-Fi?) - retrying with back-off');
    }
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    clearTimeout(this.reconnectTimer);
    const delay = this.backoff;
    this.backoff = Math.min(this.backoff * 2, 5000); // retry at least every 5 s
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }
}
