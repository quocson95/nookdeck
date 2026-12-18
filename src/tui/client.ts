import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { HOME } from "../config";
import { CSRF_HEADER, CSRF_VALUE } from "../guard";
import type { ConnectionStatus, TuiCliOptions, TuiCommand, TuiTarget } from "./types";

export const DEFAULT_PORT = 7420;
export const RECONNECT_BACKOFF_MS = [1000, 2000, 5000, 10000] as const;

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const MAX_PAIR_ATTEMPTS = 3;

export interface TuiTokenEntry {
  token: string;
  deviceId: string;
  name?: string;
  updatedAt: string;
}

export class PairingError extends Error {
  constructor(message: string, public readonly status?: number) {
    super(message);
    this.name = "PairingError";
  }
}

type WsWithHeaders = new (url: string, options?: { headers?: Record<string, string> }) => WebSocket;
const RawWebSocket = WebSocket as unknown as WsWithHeaders;

export function tuiTokensPath(home = HOME): string {
  return join(home, "tui-tokens.json");
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function isEnoent(err: unknown): boolean {
  return isRecord(err) && err.code === "ENOENT";
}

function parseValidPort(raw: string): number {
  if (!/^\d+$/.test(raw)) throw new Error(`Invalid port: ${raw}`);
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`Invalid port: ${raw}`);
  return n;
}

function buildTarget(rawHost: string | undefined, port: number, explicitPort: number | undefined): TuiTarget {
  if (rawHost === undefined) {
    return {
      kind: "local",
      baseUrl: `http://127.0.0.1:${port}`,
      wsUrl: `ws://127.0.0.1:${port}/ws`,
      hostKey: `127.0.0.1:${port}`,
    };
  }
  const trimmed = rawHost.trim();
  if (!trimmed) throw new Error("Invalid host URL: empty value");
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed);
  let url: URL;
  try {
    url = new URL(hasScheme ? trimmed : `http://${trimmed}`);
  } catch {
    throw new Error(`Invalid host URL: ${rawHost}`);
  }
  if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) {
    throw new Error(`Unsupported host URL protocol: ${url.protocol}`);
  }
  if (url.username || url.password) {
    throw new Error("Invalid host URL: credentials are not supported");
  }
  if (!url.hostname || url.hostname.startsWith("-")) {
    throw new Error(`Invalid host URL: ${rawHost}`);
  }
  if (url.pathname !== "/" || url.search || url.hash) {
    throw new Error(`Invalid host URL: path, query, and hash are not supported (${rawHost})`);
  }
  if (url.port) parseValidPort(url.port);
  if (explicitPort !== undefined) {
    url.port = String(explicitPort);
  } else if (!hasScheme && !url.port) {
    url.port = String(port);
  }
  const httpProto = url.protocol === "https:" || url.protocol === "wss:" ? "https:" : "http:";
  const wsProto = httpProto === "https:" ? "wss:" : "ws:";
  const effectivePort = url.port || (httpProto === "https:" ? "443" : "80");
  const hostnameLower = url.hostname.toLowerCase();
  const host = url.host;
  return {
    kind: LOCAL_HOSTS.has(hostnameLower) ? "local" : "remote",
    baseUrl: `${httpProto}//${host}`,
    wsUrl: `${wsProto}//${host}/ws`,
    hostKey: `${hostnameLower}:${effectivePort}`,
  };
}

function defaultClientName(): string {
  const short = hostname().split(".")[0]?.trim();
  return (short ? `TUI (${short})` : "Nookdeck TUI").slice(0, 60);
}

export function parseTuiCliOptions(argv: string[], env: Record<string, string | undefined> = process.env): TuiCliOptions {
  let rawHost: string | undefined;
  let explicitPort: number | undefined;
  let page: string | undefined;
  let readOnly = false;
  let once = false;
  let pin: string | undefined;
  let name: string | undefined;
  let noColor = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const takeValue = (flag: string): string => {
      const next = argv[++i];
      if (next === undefined) throw new Error(`Missing value for ${flag}`);
      return next;
    };

    if (arg === "--read-only") { readOnly = true; continue; }
    if (arg === "--once") { once = true; continue; }
    if (arg === "--no-color") { noColor = true; continue; }
    if (arg === "--port" || arg === "-p") { explicitPort = parseValidPort(takeValue(arg)); continue; }
    if (arg.startsWith("--port=")) { explicitPort = parseValidPort(arg.slice(7)); continue; }
    if (arg === "--host") { rawHost = takeValue(arg); continue; }
    if (arg.startsWith("--host=")) { rawHost = arg.slice(7); continue; }
    if (arg === "--page") { page = takeValue(arg); continue; }
    if (arg.startsWith("--page=")) { page = arg.slice(7); continue; }
    if (arg === "--pin") { pin = takeValue(arg); continue; }
    if (arg.startsWith("--pin=")) { pin = arg.slice(6); continue; }
    if (arg === "--name") { name = takeValue(arg); continue; }
    if (arg.startsWith("--name=")) { name = arg.slice(7); continue; }
    if (arg.startsWith("-")) throw new Error(`Unknown option: ${arg}`);
    throw new Error(`Unexpected argument: ${arg}`);
  }

  if (page !== undefined && !page.trim()) throw new Error("Page name/id cannot be empty");
  if (pin !== undefined && !pin.trim()) throw new Error("PIN cannot be empty");
  if (name !== undefined && !name.trim()) throw new Error("Client name cannot be empty");

  const envPort = env.NOOKDECK_PORT !== undefined && env.NOOKDECK_PORT !== "" ? parseValidPort(env.NOOKDECK_PORT) : undefined;
  const port = explicitPort ?? envPort ?? DEFAULT_PORT;
  const target = buildTarget(rawHost, port, explicitPort);

  return {
    target,
    ...(page !== undefined ? { page: page.trim() } : {}),
    readOnly,
    once,
    ...(pin !== undefined ? { pin: pin.trim() } : {}),
    name: (name ? name.trim() : defaultClientName()).slice(0, 60),
    color: !noColor && !(env.NO_COLOR && env.NO_COLOR.length > 0),
  };
}

let tokensChain: Promise<unknown> = Promise.resolve();
function withTokensLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = tokensChain.then(fn, fn);
  tokensChain = run.catch(() => {});
  return run;
}

export async function loadTuiTokens(file = tuiTokensPath()): Promise<Record<string, TuiTokenEntry>> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (err: unknown) {
    if (isEnoent(err)) return {};
    throw err;
  }
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) return {};
  const out: Record<string, TuiTokenEntry> = {};
  for (const [key, val] of Object.entries(parsed)) {
    if (isRecord(val) && typeof val.token === "string" && typeof val.deviceId === "string") {
      out[key] = {
        token: val.token,
        deviceId: val.deviceId,
        ...(typeof val.name === "string" ? { name: val.name } : {}),
        updatedAt: typeof val.updatedAt === "string" ? val.updatedAt : "",
      };
    }
  }
  return out;
}

async function writeTokensFile(file: string, tokens: Record<string, TuiTokenEntry>): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp`;
  await writeFile(tmp, JSON.stringify(tokens, null, 2) + "\n", { mode: 0o600 });
  await chmod(tmp, 0o600).catch(() => {});
  await rename(tmp, file);
}

export async function saveTuiToken(
  hostKey: string,
  entry: { token: string; deviceId: string; name?: string },
  file = tuiTokensPath(),
): Promise<void> {
  await withTokensLock(async () => {
    const tokens = await loadTuiTokens(file);
    tokens[hostKey] = {
      token: entry.token,
      deviceId: entry.deviceId,
      ...(entry.name ? { name: entry.name } : {}),
      updatedAt: new Date().toISOString(),
    };
    await writeTokensFile(file, tokens);
  });
}

export async function clearTuiToken(hostKey: string, file = tuiTokensPath()): Promise<void> {
  await withTokensLock(async () => {
    const tokens = await loadTuiTokens(file);
    if (!(hostKey in tokens)) return;
    delete tokens[hostKey];
    await writeTokensFile(file, tokens);
  });
}

export async function pairRemote(baseUrl: string, pin: string, name: string): Promise<{ token: string; deviceId: string }> {
  const url = `${baseUrl.replace(/\/+$/, "")}/api/pair`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pin, name }),
    signal: AbortSignal.timeout(10_000),
  });
  let body: any;
  try {
    body = await res.json();
  } catch {
    body = undefined;
  }
  if (!res.ok) {
    throw new PairingError(body?.error ?? `Pairing failed (${res.status})`, res.status);
  }
  if (typeof body?.token !== "string" || !body.token || typeof body?.deviceId !== "string" || !body.deviceId) {
    throw new PairingError("Invalid pairing response from server", res.status);
  }
  return { token: body.token, deviceId: body.deviceId };
}

export function commandToWsMessage(cmd: TuiCommand, reqId: string): Record<string, unknown> | null {
  switch (cmd.kind) {
    case "quit":
    case "reconnect":
      return null;
    case "press":
      return { type: "press", reqId, pageId: cmd.pageId, itemId: cmd.itemId };
    case "permission-answer":
      return { type: "permission-answer", reqId, id: cmd.id, decision: cmd.decision };
    case "question-answer":
      return {
        type: "question-answer",
        reqId,
        id: cmd.id,
        ...(cmd.answers !== undefined ? { answers: cmd.answers } : {}),
        ...(cmd.other !== undefined ? { other: cmd.other } : {}),
        ...(cmd.release !== undefined ? { release: cmd.release } : {}),
      };
    case "media":
      return { type: "media", reqId, command: cmd.command };
    case "volume":
      return {
        type: "volume",
        reqId,
        ...(cmd.level !== undefined ? { level: cmd.level } : {}),
        ...(cmd.muted !== undefined ? { muted: cmd.muted } : {}),
      };
    case "hass-control":
      return {
        type: "hass-control",
        reqId,
        pageId: cmd.pageId,
        itemId: cmd.itemId,
        op: cmd.op,
        ...(cmd.value !== undefined ? { value: cmd.value } : {}),
      };
    case "plugin-card-action":
      return {
        type: "plugin-card-action",
        reqId,
        tile: cmd.tile,
        action: cmd.action,
        ...(cmd.args !== undefined ? { args: cmd.args } : {}),
      };
  }
}

export interface TuiConnectionOptions {
  target: TuiTarget;
  name: string;
  pin?: string;
  once?: boolean;
  tokensFile?: string;
  promptPin?: (reason?: string) => Promise<string | null>;
  onStatus?: (status: ConnectionStatus, opts?: { notice?: string; closeCode?: number | null }) => void;
  onMessage?: (msg: unknown) => void;
  onError?: (err: Error) => void;
  pingIntervalMs?: number;
}

export class TuiConnection {
  private ws: WebSocket | null = null;
  private retry = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private closed = false;
  private connectGen = 0;
  private cmdSeq = 0;
  private pin: string | undefined;

  constructor(private readonly opts: TuiConnectionOptions) {
    this.pin = opts.pin;
  }

  start(): void {
    this.closed = false;
    void this.connectOnce();
  }

  reconnect(): void {
    if (this.closed) return;
    this.retry = 0;
    this.teardownSocket();
    void this.connectOnce();
  }

  close(): void {
    this.closed = true;
    this.connectGen++;
    this.teardownSocket();
  }

  sendCommand(cmd: TuiCommand): string | null {
    if (cmd.kind === "reconnect") {
      this.reconnect();
      return null;
    }
    if (cmd.kind === "quit") return null;
    const reqId = `tui-${++this.cmdSeq}`;
    const payload = commandToWsMessage(cmd, reqId);
    if (!payload) return null;
    return this.sendRaw(payload) ? reqId : null;
  }

  sendRaw(msg: unknown): boolean {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
      return true;
    }
    return false;
  }

  private teardownSocket(): void {
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = undefined; }
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = undefined; }
    const ws = this.ws;
    if (ws) {
      this.ws = null;
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      try { ws.close(1000); } catch {}
    }
  }

  private isStale(gen: number): boolean {
    return this.closed || gen !== this.connectGen;
  }

  private scheduleReconnect(): void {
    if (this.closed || this.opts.once) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    const delay = RECONNECT_BACKOFF_MS[Math.min(this.retry, RECONNECT_BACKOFF_MS.length - 1)]!;
    this.retry++;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (!this.closed) void this.connectOnce();
    }, delay);
  }

  private failFatal(err: Error, status: ConnectionStatus = "offline", closeCode?: number): void {
    this.opts.onStatus?.(status, { notice: err.message, ...(closeCode !== undefined ? { closeCode } : {}) });
    this.opts.onError?.(err);
  }

  private async resolveRemoteToken(gen: number): Promise<{ token: string; pairedFresh: boolean } | null> {
    if (this.pin === undefined) {
      const tokens = await loadTuiTokens(this.opts.tokensFile).catch(() => ({} as Record<string, TuiTokenEntry>));
      if (this.isStale(gen)) return null;
      const cached = tokens[this.opts.target.hostKey]?.token;
      if (cached) return { token: cached, pairedFresh: false };
    }

    let reason: string | undefined;
    for (let attempt = 0; attempt < MAX_PAIR_ATTEMPTS; attempt++) {
      let pin = this.pin;
      const fromCli = pin !== undefined;
      if (!pin) {
        if (!this.opts.promptPin) {
          this.failFatal(new PairingError("Remote host requires --pin (or prior pairing)"), "pair");
          return null;
        }
        this.opts.onStatus?.("pair", { notice: reason ?? "Enter pairing PIN" });
        const entered = await this.opts.promptPin(reason);
        if (this.isStale(gen)) return null;
        if (!entered || !entered.trim()) {
          this.failFatal(new PairingError("Pairing cancelled"), "offline");
          return null;
        }
        pin = entered.trim();
      }
      try {
        const paired = await pairRemote(this.opts.target.baseUrl, pin, this.opts.name);
        if (this.isStale(gen)) return null;
        this.pin = undefined;
        await saveTuiToken(this.opts.target.hostKey, { ...paired, name: this.opts.name }, this.opts.tokensFile);
        if (this.isStale(gen)) return null;
        return { token: paired.token, pairedFresh: true };
      } catch (err: any) {
        if (this.isStale(gen)) return null;
        const e = err instanceof Error ? err : new Error(String(err));
        if (err instanceof PairingError && err.status === 401) {
          this.pin = undefined;
          if (fromCli && !this.opts.promptPin) {
            this.failFatal(e, "pair");
            return null;
          }
          reason = "Invalid PIN. Try again:";
          continue;
        }
        this.opts.onStatus?.("offline", { notice: e.message });
        if (this.opts.once) {
          this.opts.onError?.(e);
        } else {
          this.scheduleReconnect();
        }
        return null;
      }
    }
    this.failFatal(new PairingError("Too many invalid PIN attempts"), "pair");
    return null;
  }

  private async connectOnce(): Promise<void> {
    const gen = ++this.connectGen;
    const useLocalTrust = this.opts.target.kind === "local" && this.pin === undefined;

    let wsUrl = this.opts.target.wsUrl;
    let pairedFresh = false;
    if (!useLocalTrust) {
      const auth = await this.resolveRemoteToken(gen);
      if (!auth || this.isStale(gen)) return;
      wsUrl = `${this.opts.target.wsUrl}?token=${encodeURIComponent(auth.token)}`;
      pairedFresh = auth.pairedFresh;
    }

    this.opts.onStatus?.("connecting");

    let ws: WebSocket;
    try {
      ws = useLocalTrust
        ? new RawWebSocket(wsUrl, { headers: { [CSRF_HEADER]: CSRF_VALUE } })
        : new RawWebSocket(wsUrl);
    } catch (err: any) {
      const e = err instanceof Error ? err : new Error(String(err));
      this.opts.onStatus?.("offline", { notice: e.message });
      if (this.opts.once) this.opts.onError?.(e);
      else this.scheduleReconnect();
      return;
    }

    this.ws = ws;
    let lastErrorMsg = "";

    ws.onopen = () => {
      if (this.ws !== ws || this.isStale(gen)) return;
      this.retry = 0;
      this.opts.onStatus?.("online", { closeCode: null });
      if (this.pingTimer) clearInterval(this.pingTimer);
      const timer = setInterval(() => this.sendRaw({ type: "ping" }), this.opts.pingIntervalMs ?? 20_000);
      this.pingTimer = timer;
      if ("unref" in timer && typeof timer.unref === "function") timer.unref();
    };

    ws.onmessage = (ev) => {
      if (this.ws !== ws || this.isStale(gen)) return;
      let msg: unknown;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      this.opts.onMessage?.(msg);
    };

    ws.onerror = (ev) => {
      if (this.ws !== ws || this.isStale(gen)) return;
      if (isRecord(ev) && typeof ev.message === "string" && ev.message) lastErrorMsg = ev.message;
    };

    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = undefined; }
      if (this.isStale(gen)) return;

      const notice = ev.reason || lastErrorMsg || undefined;
      if (ev.code === 4401 || ev.code === 4403) {
        if (useLocalTrust) {
          this.failFatal(new PairingError(notice ?? `Local Trust rejected (${ev.code})`, ev.code), "offline", ev.code);
          return;
        }
        void clearTuiToken(this.opts.target.hostKey, this.opts.tokensFile).then(() => {
          if (this.isStale(gen)) return;
          if (pairedFresh) {
            this.failFatal(new PairingError(notice ?? `Token rejected (${ev.code})`, ev.code), "pair", ev.code);
            return;
          }
          if (this.opts.once && !this.pin && !this.opts.promptPin) {
            this.failFatal(new PairingError(notice ?? `Authentication rejected (${ev.code})`, ev.code), "pair", ev.code);
            return;
          }
          void this.connectOnce();
        });
        return;
      }

      this.opts.onStatus?.("offline", { notice, closeCode: ev.code });
      if (this.opts.once) {
        this.opts.onError?.(new Error(notice ?? `Connection closed (${ev.code})`));
        return;
      }
      this.scheduleReconnect();
    };
  }
}

export function createWsConnection(opts: TuiConnectionOptions): TuiConnection {
  return new TuiConnection(opts);
}
