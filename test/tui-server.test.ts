import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rawFetch } from "./_fetch";
import { WIN } from "./_os";

const home = mkdtempSync(join(tmpdir(), "pd-tui-srv-"));
process.env.NOOKDECK_HOME = home;

const { startServer } = await import("../src/server");
const { HOME: configHome } = await import("../src/config");
const {
  PairingError,
  clearTuiToken,
  createWsConnection,
  loadTuiTokens,
  pairRemote,
  parseTuiCliOptions,
  saveTuiToken,
  tuiTokensPath,
} = await import("../src/tui/client");

type WsWithHeaders = new (url: string, options?: { headers?: Record<string, string> }) => WebSocket;
const RawWebSocket = WebSocket as unknown as WsWithHeaders;

function openWs(url: string, headers: Record<string, string> = {}) {
  const ws = new RawWebSocket(url, Object.keys(headers).length ? { headers } : undefined);
  const msgs: any[] = [];
  const waiters: Array<() => void> = [];
  const errors: string[] = [];

  ws.onmessage = (e) => {
    msgs.push(JSON.parse(String(e.data)));
    for (const w of [...waiters]) w();
  };
  ws.onerror = (e: any) => {
    if (typeof e?.message === "string") errors.push(e.message);
  };

  const next = (pred: (m: any) => boolean, ms = 3000) =>
    new Promise<any>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("timeout waiting for ws message")), ms);
      const check = () => {
        const i = msgs.findIndex(pred);
        if (i >= 0) {
          clearTimeout(t);
          resolve(msgs.splice(i, 1)[0]);
          return true;
        }
        return false;
      };
      if (check()) return;
      const w = () => {
        if (check()) {
          const idx = waiters.indexOf(w);
          if (idx >= 0) waiters.splice(idx, 1);
        }
      };
      waiters.push(w);
    });

  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.onclose = (e) => resolve({ code: e.code, reason: e.reason });
  });

  return { ws, next, closed, errors };
}

describe("parseTuiCliOptions", () => {
  test("defaults to localhost:7420 and honors NOOKDECK_PORT", () => {
    const def = parseTuiCliOptions([], {});
    expect(def.target).toEqual({
      kind: "local",
      baseUrl: "http://127.0.0.1:7420",
      wsUrl: "ws://127.0.0.1:7420/ws",
      hostKey: "127.0.0.1:7420",
    });
    expect(def.readOnly).toBe(false);
    expect(def.once).toBe(false);
    expect(def.color).toBe(true);
    expect(def.name.length).toBeGreaterThan(0);

    const envPort = parseTuiCliOptions([], { NOOKDECK_PORT: "8123" });
    expect(envPort.target.baseUrl).toBe("http://127.0.0.1:8123");
    expect(envPort.target.wsUrl).toBe("ws://127.0.0.1:8123/ws");
  });

  test("parses local/remote hosts, ports, and flags", () => {
    const byShortPort = parseTuiCliOptions(["-p", "9001"], { NOOKDECK_PORT: "8123" });
    expect(byShortPort.target.kind).toBe("local");
    expect(byShortPort.target.baseUrl).toBe("http://127.0.0.1:9001");

    const byEqPort = parseTuiCliOptions(["--port=9002"], {});
    expect(byEqPort.target.baseUrl).toBe("http://127.0.0.1:9002");

    const localhost = parseTuiCliOptions(["--host", "http://localhost:8080"], {});
    expect(localhost.target).toEqual({
      kind: "local",
      baseUrl: "http://localhost:8080",
      wsUrl: "ws://localhost:8080/ws",
      hostKey: "localhost:8080",
    });

    const ipv6 = parseTuiCliOptions(["--host", "http://[::1]:7420"], {});
    expect(ipv6.target).toEqual({
      kind: "local",
      baseUrl: "http://[::1]:7420",
      wsUrl: "ws://[::1]:7420/ws",
      hostKey: "[::1]:7420",
    });

    const remoteHttp = parseTuiCliOptions(["--host", "http://192.168.1.50:7420"], {});
    expect(remoteHttp.target).toEqual({
      kind: "remote",
      baseUrl: "http://192.168.1.50:7420",
      wsUrl: "ws://192.168.1.50:7420/ws",
      hostKey: "192.168.1.50:7420",
    });

    const remoteHttps = parseTuiCliOptions(["--host", "https://deck.tail.ts.net"], {});
    expect(remoteHttps.target).toEqual({
      kind: "remote",
      baseUrl: "https://deck.tail.ts.net",
      wsUrl: "wss://deck.tail.ts.net/ws",
      hostKey: "deck.tail.ts.net:443",
    });

    const bareHost = parseTuiCliOptions(["--host", "192.168.1.50"], {});
    expect(bareHost.target).toEqual({
      kind: "remote",
      baseUrl: "http://192.168.1.50:7420",
      wsUrl: "ws://192.168.1.50:7420/ws",
      hostKey: "192.168.1.50:7420",
    });

    const flags = parseTuiCliOptions([
      "--page", "ai",
      "--read-only",
      "--once",
      "--pin", "123456",
      "--name", "Laptop",
      "--no-color",
    ], {});
    expect(flags.page).toBe("ai");
    expect(flags.readOnly).toBe(true);
    expect(flags.once).toBe(true);
    expect(flags.pin).toBe("123456");
    expect(flags.name).toBe("Laptop");
    expect(flags.color).toBe(false);

    expect(parseTuiCliOptions([], { NO_COLOR: "1" }).color).toBe(false);
  });

  test("rejects invalid ports, URLs, and unknown flags", () => {
    for (const bad of [
      ["--port", "0"],
      ["--port", "-1"],
      ["--port", "65536"],
      ["--port", "abc"],
      ["--port"],
      ["--host"],
      ["--host", ""],
      ["--host", "ftp://192.168.1.5:7420"],
      ["--host", "http://"],
      ["--host", "http://user:pass@127.0.0.1:7420"],
      ["--host", "http://127.0.0.1:7420/extra"],
      ["--host", "http://127.0.0.1:0"],
      ["--unknown"],
    ]) {
      expect(() => parseTuiCliOptions(bad, {})).toThrow();
    }
    expect(() => parseTuiCliOptions([], { NOOKDECK_PORT: "0" })).toThrow();
  });
});

describe("Local Trust WebSocket auth and remote pairing", () => {
  let app: Awaited<ReturnType<typeof startServer>>;
  let base: string;
  let prevLayout: unknown = null;
  const ran: any[] = [];

  beforeAll(async () => {
    const q = (id: any) => ({ id, name: id, windows: [{ id: "w", label: "5 hours", usedPercent: 22 }], updatedAt: 1 });
    app = await startServer({
      port: 0,
      pin: "246810",
      hostName: async () => "my-mac",
      aiSources: {
        claude: async () => q("claude"),
        codex: async () => q("codex"),
        antigravity: async () => q("antigravity"),
        sessions: async () => [{ id: "s1", tool: "claude", project: "nookdeck", state: "idle", updatedAt: 1 }],
      },
      aiSessionsMs: 60_000,
      deps: {
        runAction: async (a) => { ran.push(a); },
        startStats: (cb) => {
          const emit = () => cb({
            cpu: 12,
            memUsed: 1024,
            memTotal: 4096,
            uptime: 100,
            load: [0.5, 0.4, 0.3],
            loadKind: "loadavg",
            time: Date.now(),
            host: "my-mac",
            net: { rx: 10, tx: 20 },
            volume: { level: 50, muted: false },
            ncpu: 4,
          });
          const timer = setInterval(emit, 20);
          return () => clearInterval(timer);
        },
        setVolume: async () => {},
        readVolume: async () => ({ level: 50, muted: false }),
        readMedia: async () => null,
        fetchArtwork: async () => undefined,
        topProcesses: async () => [],
      },
    });
    base = `http://127.0.0.1:${app.port}`;
    prevLayout = await (await fetch(`${base}/api/layout`)).json();
    const put = await fetch(`${base}/api/layout`, {
      method: "PUT",
      headers: { "content-type": "application/json", "x-nookdeck": "1" },
      body: JSON.stringify({
        version: 1,
        pages: [
          {
            id: "home",
            name: "Home",
            columns: 4,
            rows: 2,
            items: [
              { id: "b-web", kind: "button", label: "GitHub", x: 0, y: 0, action: { type: "open", target: "https://github.com" } },
            ],
          },
        ],
      }),
    });
    if (!put.ok) throw new Error(`failed to set test layout: ${put.status}`);
  });

  afterAll(async () => {
    if (prevLayout) {
      await fetch(`${base}/api/layout`, {
        method: "PUT",
        headers: { "content-type": "application/json", "x-nookdeck": "1" },
        body: JSON.stringify(prevLayout),
      }).catch(() => {});
    }
    app.stop();
  });

  test("loopback + x-nookdeck: 1 connects without token, gets hello/layout/stats/ai, sends press, stays out of devices.json", async () => {
    const devicesPath = join(configHome, "devices.json");
    const beforeFile = existsSync(devicesPath) ? readFileSync(devicesPath, "utf8") : null;
    const beforeApi = (await (await fetch(`${base}/api/devices`)).json()) as any[];

    const c = openWs(`ws://localhost:${app.port}/ws`, { "x-nookdeck": "1" });
    const hello = await c.next((m) => m.type === "hello");
    expect(hello.local).toBe(true);
    expect(hello.deviceId).toMatch(/^local-[0-9a-f]{8}$/);
    expect(hello.pages.length).toBeGreaterThan(0);

    await c.next((m) => m.type === "layout");
    const stats = await c.next((m) => m.type === "stats");
    expect(stats.stats.cpu).toBe(12);
    const ai = await c.next((m) => m.type === "ai");
    expect(Array.isArray(ai.ai.providers)).toBe(true);

    c.ws.send(JSON.stringify({ type: "press", reqId: "lt-1", pageId: "home", itemId: "b-web" }));
    expect(await c.next((m) => m.type === "result" && m.reqId === "lt-1")).toEqual({
      type: "result",
      reqId: "lt-1",
      ok: true,
    });
    expect(ran.at(-1)).toEqual({ type: "open", target: "https://github.com" });

    // Local Trust session never enters devices.json or /api/devices
    const afterFile = existsSync(devicesPath) ? readFileSync(devicesPath, "utf8") : null;
    expect(afterFile).toBe(beforeFile);
    if (afterFile) expect(afterFile).not.toContain(hello.deviceId);
    const afterApi = (await (await fetch(`${base}/api/devices`)).json()) as any[];
    expect(afterApi.length).toBe(beforeApi.length);
    expect(afterApi.some((d) => d.id === hello.deviceId)).toBe(false);

    // /api/devices/reload with deviceId matches paired devices only; without deviceId broadcasts to all
    const targeted = await (await fetch(`${base}/api/devices/reload`, {
      method: "POST",
      body: JSON.stringify({ deviceId: hello.deviceId }),
    })).json() as any;
    expect(targeted).toEqual({ ok: true, count: 0 });

    const broadcast = await (await fetch(`${base}/api/devices/reload`, { method: "POST" })).json() as any;
    expect(broadcast.ok).toBe(true);
    expect(broadcast.count).toBeGreaterThanOrEqual(1);
    await c.next((m) => m.type === "reload");

    c.ws.close();
    await c.closed;
  });

  test("loopback without x-nookdeck: 1 closes with 4401", async () => {
    const c = openWs(`ws://127.0.0.1:${app.port}/ws`);
    const closed = await c.closed;
    expect(closed.code).toBe(4401);
  });

  test("loopback with cross-site Origin: https://evil.example is rejected 403", async () => {
    const httpRes = await rawFetch(`http://127.0.0.1:${app.port}/ws`, {
      headers: { origin: "https://evil.example", "x-nookdeck": "1" },
    });
    expect(httpRes.status).toBe(403);

    const c = openWs(`ws://127.0.0.1:${app.port}/ws`, {
      origin: "https://evil.example",
      "x-nookdeck": "1",
    });
    const closed = await c.closed;
    expect(closed.code).not.toBe(1000);
    expect(c.errors.some((e) => e.includes("403"))).toBe(true);
  });

  test("non-loopback Host without token closes with 4401 even with x-nookdeck: 1", async () => {
    const c = openWs(`ws://127.0.0.1:${app.port}/ws`, {
      host: `my-mac.local:${app.port}`,
      "x-nookdeck": "1",
    });
    const closed = await c.closed;
    expect(closed.code).toBe(4401);
  });

  test("invalid token on loopback does not fall back to Local Trust", async () => {
    const c = openWs(`ws://127.0.0.1:${app.port}/ws?token=invalid-token`, { "x-nookdeck": "1" });
    const closed = await c.closed;
    expect(closed.code).toBe(4401);
  });

  test("pairRemote and tui-tokens.json caching", async () => {
    await expect(pairRemote(base, "000000", "BadClient")).rejects.toThrow(PairingError);
    try {
      await pairRemote(base, "000000", "BadClient");
    } catch (err: any) {
      expect(err).toBeInstanceOf(PairingError);
      expect(err.status).toBe(401);
    }

    const paired = await pairRemote(base, app.pin, "TuiBox");
    expect(paired.token).toMatch(/^[0-9a-f]{64}$/);
    expect(paired.deviceId).toMatch(/^[0-9a-f]{16}$/);

    const file = tuiTokensPath();
    expect(file).toBe(join(configHome, "tui-tokens.json"));

    const hostKey = `remote-test:${app.port}`;
    await saveTuiToken(hostKey, { ...paired, name: "TuiBox" });
    if (!WIN) {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }

    const loaded = await loadTuiTokens();
    expect(loaded[hostKey]?.token).toBe(paired.token);
    expect(loaded[hostKey]?.deviceId).toBe(paired.deviceId);
    expect(loaded[hostKey]?.name).toBe("TuiBox");

    await clearTuiToken(hostKey);
    const afterClear = await loadTuiTokens();
    expect(afterClear[hostKey]).toBeUndefined();

    // Clean up paired device
    await fetch(`${base}/api/devices/${paired.deviceId}`, { method: "DELETE" });
  });

  test("TuiConnection works with Local Trust and clears cached token on 4403 revoke", async () => {
    // 1. Local Trust via TuiConnection
    const localMsgs: any[] = [];
    const statuses: string[] = [];
    const localTarget = parseTuiCliOptions(["--port", String(app.port)], {}).target;

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("local TuiConnection timeout")), 4000);
      let reqId: string | null = null;
      const conn = createWsConnection({
        target: localTarget,
        name: "TestLocal",
        onStatus: (s) => statuses.push(s),
        onMessage: (m: any) => {
          localMsgs.push(m);
          if (m?.type === "layout" && !reqId) {
            reqId = conn.sendCommand({ kind: "press", pageId: "home", itemId: "b-web" });
          }
          if (reqId && m?.type === "result" && m.reqId === reqId) {
            clearTimeout(timer);
            expect(m.ok).toBe(true);
            conn.close();
            resolve();
          }
        },
        onError: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      conn.start();
    });

    expect(statuses).toContain("connecting");
    expect(statuses).toContain("online");
    expect(localMsgs.find((m) => m.type === "hello")?.local).toBe(true);

    // 2. Remote pairing + token cache + 4403 revocation cleanup
    const remoteHostKey = `127.0.0.1:${app.port}`;
    await clearTuiToken(remoteHostKey);
    const remoteTarget = {
      kind: "remote" as const,
      baseUrl: base,
      wsUrl: `ws://127.0.0.1:${app.port}/ws`,
      hostKey: remoteHostKey,
    };

    let pairedDeviceId = "";
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("remote TuiConnection timeout")), 4000);
      let revoked = false;
      const conn = createWsConnection({
        target: remoteTarget,
        name: "TestRemote",
        pin: app.pin,
        once: true,
        onMessage: async (m: any) => {
          if (m?.type === "hello") {
            expect(m.local).toBe(false);
            pairedDeviceId = m.deviceId;
            const tokens = await loadTuiTokens();
            expect(tokens[remoteHostKey]?.deviceId).toBe(pairedDeviceId);
            revoked = true;
            await fetch(`${base}/api/devices/${pairedDeviceId}`, { method: "DELETE" });
          }
        },
        onError: async (err) => {
          clearTimeout(timer);
          if (!revoked) {
            reject(err);
            return;
          }
          const tokens = await loadTuiTokens();
          expect(tokens[remoteHostKey]).toBeUndefined();
          conn.close();
          resolve();
        },
      });
      conn.start();
    });
  });
});
