import { describe, expect, test } from "bun:test";
import { validateAnswers } from "../src/questions";
import { parseTerminalInput } from "../src/tui/input";
import {
  applyConnectionStatus,
  applyWsMessage,
  createDeckState,
  createUiState,
  reduceUiEvent,
  resolveActivePage,
  syncUiWithDeck,
} from "../src/tui/state";
import type { DeckState, Hitbox, Layout, Stats } from "../src/tui/types";

function makeStats(over: Partial<Stats> = {}): Stats {
  return {
    cpu: 25,
    memUsed: 4 * 1024 ** 3,
    memTotal: 16 * 1024 ** 3,
    uptime: 3661,
    load: [1.25, 0.9, 0.7],
    loadKind: "loadavg",
    time: 1700000000000,
    host: "devbox",
    net: { rx: 1024, tx: 512 },
    volume: { level: 60, muted: false },
    ncpu: 8,
    ...over,
  };
}

function makeLayout(): Layout {
  return {
    version: 1,
    pages: [
      {
        id: "overview",
        name: "Overview",
        columns: 4,
        rows: 2,
        items: [
          { id: "w-clock", kind: "widget", widget: "clock", x: 0, y: 0, w: 2, h: 1 },
          { id: "w-media", kind: "widget", widget: "nowplaying", x: 2, y: 0, w: 2, h: 1 },
          { id: "b-run", kind: "button", label: "Build", x: 0, y: 1, action: { type: "shell", command: "bun test" } },
          { id: "w-light", kind: "widget", widget: "entity", x: 1, y: 1, entity: { id: "light.desk" } },
          { id: "w-card", kind: "widget", widget: "plugin", x: 2, y: 1, plugin: { id: "dev.test", widget: "controls" } },
          { id: "b-next", kind: "button", label: "Go Keys", x: 3, y: 1, action: { type: "page", page: "keys" } },
        ],
      },
      {
        id: "keys",
        name: "Keys",
        columns: 4,
        rows: 2,
        items: [
          { id: "w-notes", kind: "widget", widget: "notifications", x: 0, y: 0 },
          { id: "w-onair", kind: "widget", widget: "onair", x: 1, y: 0, action: { type: "onair" } },
          { id: "b-back", kind: "button", label: "Home", x: 3, y: 1, action: { type: "page", page: "overview" } },
        ],
      },
    ],
  };
}

describe("parseTerminalInput", () => {
  test("parses CSI/SS3 arrows, Shift-Tab, control chars, and printable UTF-8", () => {
    const events = parseTerminalInput("\x1b[A\x1b[B\x1b[C\x1b[D\x1b[Z\x1bOA\x03\r\n\x7f\b\x1b\t café");
    expect(events).toEqual([
      { kind: "nav", dx: 0, dy: -1 },
      { kind: "nav", dx: 0, dy: 1 },
      { kind: "nav", dx: 1, dy: 0 },
      { kind: "nav", dx: -1, dy: 0 },
      { kind: "key", key: "backtab" },
      { kind: "nav", dx: 0, dy: -1 },
      { kind: "quit" },
      { kind: "activate" },
      { kind: "backspace" },
      { kind: "backspace" },
      { kind: "esc" },
      { kind: "key", key: "tab" },
      { kind: "key", key: "space" },
      { kind: "key", key: "c" },
      { kind: "key", key: "a" },
      { kind: "key", key: "f" },
      { kind: "key", key: "é" },
    ]);
  });

  test("parses SGR mouse press button 0 and ignores release, scroll, and right click", () => {
    const buf = Buffer.from("\x1b[<0;14;7M\x1b[<0;14;7m\x1b[<64;14;7M\x1b[<65;14;7M\x1b[<2;14;7M\x1b[<32;14;7M", "utf8");
    expect(parseTerminalInput(buf)).toEqual([{ kind: "mouse-click", x: 14, y: 7 }]);
  });

  test("swallows unknown CSI sequences without leaking characters", () => {
    expect(parseTerminalInput("\x1b[1;5C\x1b[200~a\x1b[201~")).toEqual([{ kind: "key", key: "a" }]);
  });
});

describe("applyWsMessage & applyConnectionStatus", () => {
  test("handles hello, layout, theme-override, sleep, onair, pair-revoked, and connection status", () => {
    let s = createDeckState();
    expect(s.status).toBe("connecting");

    s = applyWsMessage(s, { type: "hello", deviceId: "dev-1", local: true });
    expect(s.status).toBe("online");
    expect(s.deviceId).toBe("dev-1");
    expect(s.localSession).toBe(true);
    expect(s.notice).toBe("");

    const layout = makeLayout();
    s = applyWsMessage(s, { type: "layout", layout });
    expect(s.layout).toEqual(layout);

    s = applyWsMessage(s, { type: "theme-override", mode: "light" });
    expect(s.modeOverride).toBe("light");
    s = applyWsMessage(s, { type: "theme-override", mode: "auto" });
    expect(s.modeOverride).toBeNull();

    s = applyWsMessage(s, { type: "sleep" }, 5000);
    expect(s.sleepAt).toBe(5000);

    s = applyWsMessage(s, {
      type: "onair",
      on: true,
      since: 4000,
      sources: ["mic", "manual"],
      mic: { inUse: true, muted: false },
      camera: { inUse: false },
    });
    expect(s.onair?.on).toBe(true);
    expect(s.onair?.sources).toEqual(["mic", "manual"]);

    s = applyWsMessage(s, { type: "pair-revoked" });
    expect(s.status).toBe("pair");
    expect(s.deviceId).toBeNull();
    expect(s.notice.length).toBeGreaterThan(0);

    s = applyConnectionStatus(s, "offline", { notice: "Socket closed", closeCode: 1006 });
    expect(s.status).toBe("offline");
    expect(s.notice).toBe("Socket closed");
    expect(s.closeCode).toBe(1006);
  });

  test("caps statsHistory to 30 samples across all metrics", () => {
    let s = createDeckState();
    for (let i = 1; i <= 35; i++) {
      s = applyWsMessage(s, {
        type: "stats",
        stats: makeStats({
          cpu: i,
          gpu: { util: i * 2 },
          memUsed: i * 100,
          memTotal: 1000,
          net: { rx: i * 10, tx: i * 20 },
          load: [i / 10, 0.5, 0.2],
        }),
      });
    }
    expect(s.statsHistory.cpu).toHaveLength(30);
    expect(s.statsHistory.cpu[0]).toBe(6);
    expect(s.statsHistory.cpu[29]).toBe(35);
    expect(s.statsHistory.gpu).toHaveLength(30);
    expect(s.statsHistory.gpu[29]).toBe(70);
    expect(s.statsHistory.memPct).toHaveLength(30);
    expect(s.statsHistory.rx[29]).toBe(350);
    expect(s.statsHistory.tx[29]).toBe(700);
    expect(s.statsHistory.load[29]).toBe(3.5);
  });

  test("handles media, lastMedia fallback, and artwork retention", () => {
    let s = createDeckState();
    s = applyWsMessage(s, {
      type: "media",
      media: {
        app: "Spotify",
        title: "Track A",
        artist: "Artist",
        album: "Album",
        playing: true,
        position: 10,
        duration: 180,
        artwork: "data:image/jpeg;base64,abc",
      },
    });
    expect(s.media?.artwork).toBe("data:image/jpeg;base64,abc");

    // Artwork omitted for same track is preserved
    s = applyWsMessage(s, {
      type: "media",
      media: { app: "Spotify", title: "Track A", artist: "Artist", album: "Album", playing: false, position: 15, duration: 180 },
    });
    expect(s.media?.artwork).toBe("data:image/jpeg;base64,abc");

    // Null media falls back to msg.last
    s = applyWsMessage(s, {
      type: "media",
      media: null,
      last: { app: "Music", title: "Old Track", artist: "Other", album: "", playing: true, position: 30, duration: 120 },
    });
    expect(s.media).toBeNull();
    expect(s.lastMedia?.title).toBe("Old Track");
    expect(s.lastMedia?.playing).toBe(false);
  });

  test("handles ai, permission/question lifecycle, hass, weather, pushed, plugin, notifications, notify, goto, sounds", () => {
    let s = createDeckState();
    s = applyWsMessage(s, {
      type: "ai",
      ai: { providers: [{ id: "claude", name: "Claude", windows: [], updatedAt: 1 }], sessions: [] },
    });
    expect(s.ai?.providers).toHaveLength(1);

    s = applyWsMessage(s, {
      type: "permission",
      request: { id: "perm-1", source: "claude", project: "repo", tool: "Bash", summary: "ls", risk: "low", createdAt: 1, expiresAt: 2 },
    });
    expect(s.perms).toHaveLength(1);
    s = applyWsMessage(s, { type: "permission-resolved", id: "perm-1" });
    expect(s.perms).toHaveLength(0);

    s = applyWsMessage(s, {
      type: "question",
      request: {
        id: "q-1",
        project: "repo",
        questions: [{ question: "Pick one?", options: [{ label: "A" }, { label: "B" }] }],
        createdAt: 1,
        expiresAt: 2,
      },
    });
    expect(s.questions).toHaveLength(1);
    s = applyWsMessage(s, { type: "question-resolved", id: "q-1" });
    expect(s.questions).toHaveLength(0);

    s = applyWsMessage(s, {
      type: "hass",
      connected: true,
      entities: {
        "light.desk": { state: "on", name: "Desk", domain: "light" },
        "switch.fan": { state: "off", name: "Fan", domain: "switch" },
      },
    });
    s = applyWsMessage(s, {
      type: "hass",
      connected: true,
      entities: { "light.desk": { state: "off" }, "switch.fan": null },
    });
    expect(s.hass?.entities["light.desk"]?.state).toBe("off");
    expect(s.hass?.entities["switch.fan"]).toBeUndefined();

    s = applyWsMessage(s, {
      type: "weather",
      items: {
        "w-wx": { now: { temp: 26, condition: "Clear", code: 0, icon: "sun" }, hourly: [], daily: [], source: "open-meteo", location: "Tokyo", units: "metric", tempUnit: "c", updatedAt: 10 },
      },
    });
    expect(s.weather["w-wx"]?.location).toBe("Tokyo");

    s = applyWsMessage(s, { type: "pushed", values: { deploy: { value: "ok", sub: "main", ttl: 60 } } }, 1000);
    s = applyWsMessage(s, { type: "pushed", key: "temp", value: 42, unit: "°C" }, 2000);
    expect(s.pushed.deploy?.value).toBe("ok");
    expect(s.pushed.temp?.unit).toBe("°C");
    expect(s.pushed.temp?.at).toBe(2000);

    s = applyWsMessage(s, {
      type: "plugin",
      items: {
        "w-card": {
          render: "card",
          data: { root: { t: "col", children: [{ t: "button", label: "Deploy", action: "deploy" }] } },
        },
        "w-stat": { render: "stat", data: { value: 99, unit: "%" } },
      },
    });
    expect(s.plugins["w-card"]).toMatchObject({ render: "card" });
    expect(s.plugins["w-stat"]).toMatchObject({ render: "stat" });

    s = applyWsMessage(s, {
      type: "notifications",
      items: [
        { id: "n1", title: "Older", at: 100 },
        { id: "n2", title: "Newer", at: 200 },
      ],
    });
    expect(s.notes.map((n) => n.id)).toEqual(["n2", "n1"]);

    s = applyWsMessage(s, { type: "notify", notification: { id: "n1", title: "Updated", at: 300 } });
    expect(s.notes.map((n) => n.id)).toEqual(["n1", "n2"]);
    expect(s.notes[0]?.title).toBe("Updated");

    s = applyWsMessage(s, { type: "goto", id: "g1", pageId: "keys", countdown: 5, reason: "Alert" }, 900);
    expect(s.goto).toEqual({ id: "g1", pageId: "keys", countdown: 5, reason: "Alert", at: 900 });

    s = applyWsMessage(s, { type: "sounds-playing", ids: ["snd:abc", { id: "def" }] });
    expect(s.sounds).toEqual(["abc", "def"]);
    s = applyWsMessage(s, { type: "stop-sounds" });
    expect(s.sounds).toEqual([]);
  });
});

describe("resolveActivePage, syncUiWithDeck & reduceUiEvent", () => {
  function setupDeck(): DeckState {
    let d = createDeckState();
    d = applyWsMessage(d, { type: "hello", local: true });
    d = applyWsMessage(d, { type: "layout", layout: makeLayout() });
    d = applyWsMessage(d, { type: "stats", stats: makeStats({ volume: { level: 98, muted: false } }) });
    d = applyWsMessage(d, {
      type: "plugin",
      items: {
        "w-card": {
          render: "card",
          data: {
            root: {
              t: "col",
              children: [
                { t: "button", label: "Start", action: "start", args: { env: "prod" } },
                { t: "button", label: "Stop", action: "stop" },
              ],
            },
          },
        },
      },
    });
    return d;
  }

  test("resolveActivePage matches preferred id or case-insensitive name, else activePageId, else first", () => {
    const layout = makeLayout();
    expect(resolveActivePage(layout, "overview", "KEYS")?.id).toBe("keys");
    expect(resolveActivePage(layout, "overview", "keys")?.id).toBe("keys");
    expect(resolveActivePage(layout, "keys", "missing")?.id).toBe("keys");
    expect(resolveActivePage(layout, null)?.id).toBe("overview");
    expect(resolveActivePage(null, null)).toBeNull();
  });

  test("syncUiWithDeck opens permission/question prompts only when interactive and closes when resolved", () => {
    let deck = setupDeck();
    deck = applyWsMessage(deck, {
      type: "permission",
      request: { id: "p1", source: "claude", project: "app", tool: "Bash", summary: "rm -rf /tmp/x", risk: "medium", createdAt: 1, expiresAt: 2 },
    });

    const roUi = syncUiWithDeck(createUiState(), deck, { readOnly: true, preferredPage: "keys" });
    expect(roUi.activePageId).toBe("keys");
    expect(roUi.modal.kind).toBe("none");

    const rwUi = syncUiWithDeck(createUiState(), deck, { readOnly: false });
    expect(rwUi.modal).toEqual({ kind: "permission", id: "p1" });

    // Dismissing keeps it from reopening on subsequent syncs
    const dismissed = reduceUiEvent(rwUi, deck, { kind: "esc" }, { readOnly: false, cols: 80 });
    expect(dismissed.ui.modal.kind).toBe("none");
    expect(dismissed.ui.dismissedPromptIds).toContain("p1");
    expect(syncUiWithDeck(dismissed.ui, deck, { readOnly: false }).modal.kind).toBe("none");

    // Resolving in deck closes open permission modal
    const resolvedDeck = applyWsMessage(deck, { type: "permission-resolved", id: "p1" });
    expect(syncUiWithDeck(rwUi, resolvedDeck, { readOnly: false }).modal.kind).toBe("none");
  });

  test("navigation across tile spans, list fallback, page switching, and local page buttons", () => {
    const deck = setupDeck();
    let ui = syncUiWithDeck(createUiState(), deck, { readOnly: false });
    expect(ui.cursorX).toBe(0);
    expect(ui.cursorY).toBe(0);

    // w-clock spans w=2 (0..1); pressing Right lands on w-media at x=2
    ui = reduceUiEvent(ui, deck, { kind: "nav", dx: 1, dy: 0 }, { readOnly: false, cols: 80 }).ui;
    expect(ui.cursorX).toBe(2);
    expect(ui.cursorY).toBe(0);

    // vim keys j moves down to w-card (x=2, y=1)
    ui = reduceUiEvent(ui, deck, { kind: "key", key: "j" }, { readOnly: false, cols: 80 }).ui;
    expect(ui.cursorX).toBe(2);
    expect(ui.cursorY).toBe(1);

    // l moves right to b-next (page button to "keys")
    ui = reduceUiEvent(ui, deck, { kind: "key", key: "l" }, { readOnly: false, cols: 80 }).ui;
    expect(ui.cursorX).toBe(3);

    const pagePress = reduceUiEvent(ui, deck, { kind: "activate" }, { readOnly: true, cols: 80 });
    expect(pagePress.ui.activePageId).toBe("keys");
    expect(pagePress.commands).toEqual([]);

    // Tab / [ / 1-9 page switching
    ui = reduceUiEvent(pagePress.ui, deck, { kind: "key", key: "tab" }, { readOnly: false, cols: 80 }).ui;
    expect(ui.activePageId).toBe("overview");
    ui = reduceUiEvent(ui, deck, { kind: "key", key: "[" }, { readOnly: false, cols: 80 }).ui;
    expect(ui.activePageId).toBe("keys");
    ui = reduceUiEvent(ui, deck, { kind: "key", key: "1" }, { readOnly: false, cols: 80 }).ui;
    expect(ui.activePageId).toBe("overview");

    // Narrow cols (< 4 * 12 = 48) uses list mode
    ui = reduceUiEvent(ui, deck, { kind: "nav", dx: 0, dy: 1 }, { readOnly: false, cols: 30 }).ui;
    expect(ui.listIndex).toBe(1);
  });

  test("read-only mode blocks mutations with toast while allowing modals & navigation", () => {
    const deck = setupDeck();
    let ui = syncUiWithDeck(createUiState(), deck, { readOnly: true });
    // Move to b-run at (0, 1)
    ui = reduceUiEvent(ui, deck, { kind: "nav", dx: 0, dy: 1 }, { readOnly: true, cols: 80 }).ui;
    const blockedPress = reduceUiEvent(ui, deck, { kind: "activate" }, { readOnly: true, cols: 80, now: 100 });
    expect(blockedPress.commands).toEqual([]);
    expect(blockedPress.ui.toast?.text).toBe("Read-only mode");

    // Entity modal blocked in read-only
    ui = reduceUiEvent(ui, deck, { kind: "nav", dx: 1, dy: 0 }, { readOnly: true, cols: 80 }).ui;
    const blockedEntity = reduceUiEvent(ui, deck, { kind: "activate" }, { readOnly: true, cols: 80, now: 101 });
    expect(blockedEntity.ui.modal.kind).toBe("none");
    expect(blockedEntity.ui.toast?.text).toBe("Read-only mode");

    // Help & notifications modals still open
    const help = reduceUiEvent(ui, deck, { kind: "key", key: "?" }, { readOnly: true, cols: 80 });
    expect(help.ui.modal.kind).toBe("help");
    const closed = reduceUiEvent(help.ui, deck, { kind: "key", key: "?" }, { readOnly: true, cols: 80 });
    expect(closed.ui.modal.kind).toBe("none");

    const notes = reduceUiEvent(ui, deck, { kind: "key", key: "n" }, { readOnly: true, cols: 80 });
    expect(notes.ui.modal.kind).toBe("notifications");
  });

  test("media, entity, plugin, permission, and question modals emit expected commands", () => {
    let deck = setupDeck();
    let ui = syncUiWithDeck(createUiState(), deck, { readOnly: false });

    // Media modal via w-media
    ui = reduceUiEvent(ui, deck, { kind: "nav", dx: 1, dy: 0 }, { readOnly: false, cols: 80 }).ui;
    ui = reduceUiEvent(ui, deck, { kind: "activate" }, { readOnly: false, cols: 80 }).ui;
    expect(ui.modal.kind).toBe("media");
    expect(reduceUiEvent(ui, deck, { kind: "key", key: "space" }, { readOnly: false, cols: 80 }).commands).toEqual([
      { kind: "media", command: "playpause" },
    ]);
    expect(reduceUiEvent(ui, deck, { kind: "key", key: "n" }, { readOnly: false, cols: 80 }).commands).toEqual([
      { kind: "media", command: "next" },
    ]);
    expect(reduceUiEvent(ui, deck, { kind: "key", key: "b" }, { readOnly: false, cols: 80 }).commands).toEqual([
      { kind: "media", command: "previous" },
    ]);
    // 98 + 5 clamps to 100
    expect(reduceUiEvent(ui, deck, { kind: "key", key: "+" }, { readOnly: false, cols: 80 }).commands).toEqual([
      { kind: "volume", level: 100 },
    ]);
    expect(reduceUiEvent(ui, deck, { kind: "key", key: "-" }, { readOnly: false, cols: 80 }).commands).toEqual([
      { kind: "volume", level: 93 },
    ]);
    expect(reduceUiEvent(ui, deck, { kind: "key", key: "m" }, { readOnly: false, cols: 80 }).commands).toEqual([
      { kind: "volume", muted: true },
    ]);
    ui = reduceUiEvent(ui, deck, { kind: "esc" }, { readOnly: false, cols: 80 }).ui;
    expect(ui.modal.kind).toBe("none");

    // Entity modal via w-light
    ui = { ...ui, cursorX: 1, cursorY: 1 };
    ui = reduceUiEvent(ui, deck, { kind: "activate" }, { readOnly: false, cols: 80 }).ui;
    expect(ui.modal).toEqual({ kind: "entity", pageId: "overview", itemId: "w-light" });
    expect(reduceUiEvent(ui, deck, { kind: "key", key: "t" }, { readOnly: false, cols: 80 }).commands).toEqual([
      { kind: "hass-control", pageId: "overview", itemId: "w-light", op: "toggle" },
    ]);
    expect(reduceUiEvent(ui, deck, { kind: "key", key: "+" }, { readOnly: false, cols: 80 }).commands).toEqual([
      { kind: "hass-control", pageId: "overview", itemId: "w-light", op: "step", value: 1 },
    ]);
    expect(reduceUiEvent(ui, deck, { kind: "key", key: "-" }, { readOnly: false, cols: 80 }).commands).toEqual([
      { kind: "hass-control", pageId: "overview", itemId: "w-light", op: "step", value: -1 },
    ]);
    ui = reduceUiEvent(ui, deck, { kind: "esc" }, { readOnly: false, cols: 80 }).ui;

    // Plugin modal via w-card
    ui = { ...ui, cursorX: 2, cursorY: 1 };
    ui = reduceUiEvent(ui, deck, { kind: "activate" }, { readOnly: false, cols: 80 }).ui;
    expect(ui.modal).toEqual({ kind: "plugin", pageId: "overview", itemId: "w-card", selectedAction: 0 });
    ui = reduceUiEvent(ui, deck, { kind: "nav", dx: 0, dy: 1 }, { readOnly: false, cols: 80 }).ui;
    expect(reduceUiEvent(ui, deck, { kind: "activate" }, { readOnly: false, cols: 80 }).commands).toEqual([
      { kind: "plugin-card-action", tile: "w-card", action: "stop" },
    ]);
    ui = reduceUiEvent(ui, deck, { kind: "nav", dx: 0, dy: -1 }, { readOnly: false, cols: 80 }).ui;
    expect(reduceUiEvent(ui, deck, { kind: "activate" }, { readOnly: false, cols: 80 }).commands).toEqual([
      { kind: "plugin-card-action", tile: "w-card", action: "start", args: { env: "prod" } },
    ]);
    ui = reduceUiEvent(ui, deck, { kind: "esc" }, { readOnly: false, cols: 80 }).ui;

    // Permission allow/deny
    deck = applyWsMessage(deck, {
      type: "permission",
      request: { id: "perm-9", source: "claude", project: "app", tool: "Write", summary: "a.ts", risk: "high", createdAt: 1, expiresAt: 2 },
    });
    ui = syncUiWithDeck(ui, deck, { readOnly: false });
    const allowed = reduceUiEvent(ui, deck, { kind: "key", key: "y" }, { readOnly: false, cols: 80 });
    expect(allowed.commands).toEqual([{ kind: "permission-answer", id: "perm-9", decision: "allow" }]);
    deck = applyWsMessage(deck, { type: "permission-resolved", id: "perm-9" });

    // Question multiSelect + customMode (q/h/j/k/l type literally!)
    deck = applyWsMessage(deck, {
      type: "question",
      request: {
        id: "q-multi",
        project: "app",
        questions: [{ question: "Targets?", options: [{ label: "iOS" }, { label: "Android" }], multiSelect: true }],
        createdAt: 1,
        expiresAt: 2,
      },
    });
    ui = syncUiWithDeck(allowed.ui, deck, { readOnly: false });
    expect(ui.modal.kind).toBe("question");

    ui = reduceUiEvent(ui, deck, { kind: "key", key: "2" }, { readOnly: false, cols: 80 }).ui;
    ui = reduceUiEvent(ui, deck, { kind: "key", key: "1" }, { readOnly: false, cols: 80 }).ui;
    const multiSub = reduceUiEvent(ui, deck, { kind: "activate" }, { readOnly: false, cols: 80 });
    expect(multiSub.commands).toEqual([
      { kind: "question-answer", id: "q-multi", answers: { "Targets?": "iOS, Android" } },
    ]);

    // Custom free-text mode
    let customUi = reduceUiEvent(ui, deck, { kind: "key", key: "o" }, { readOnly: false, cols: 80 }).ui;
    for (const ch of ["q", "h", "j", "space", "k", "l"]) {
      customUi = reduceUiEvent(customUi, deck, { kind: "key", key: ch }, { readOnly: false, cols: 80 }).ui;
    }
    customUi = reduceUiEvent(customUi, deck, { kind: "backspace" }, { readOnly: false, cols: 80 }).ui;
    const customSub = reduceUiEvent(customUi, deck, { kind: "activate" }, { readOnly: false, cols: 80 });
    expect(customSub.commands).toEqual([
      { kind: "question-answer", id: "q-multi", answers: { "Targets?": "qhj k" }, other: ["Targets?"] },
    ]);
    const cmd = customSub.commands[0] as Extract<import("../src/tui/types").TuiCommand, { kind: "question-answer" }>;
    expect(validateAnswers(deck.questions[0]!.questions, cmd.answers, cmd.other)).toEqual({
      answers: { "Targets?": "qhj k" },
    });

    // Multi-question step progression + validateAnswers compatibility
    let multiDeck = setupDeck();
    const twoQs = [
      { question: "Env?", options: [{ label: "Dev" }, { label: "Prod" }] },
      { question: "Checks?", options: [{ label: "Unit" }, { label: "E2E" }], multiSelect: true },
    ];
    multiDeck = applyWsMessage(multiDeck, {
      type: "question",
      request: { id: "q-step", project: "app", questions: twoQs, createdAt: 1, expiresAt: 2 },
    });
    let mUi = syncUiWithDeck(createUiState(), multiDeck, { readOnly: false });
    const step1 = reduceUiEvent(mUi, multiDeck, { kind: "key", key: "2" }, { readOnly: false, cols: 80 });
    expect(step1.commands).toEqual([]);
    expect(step1.ui.modal.kind === "question" && step1.ui.modal.step).toBe(1);
    const step2Sel = reduceUiEvent(step1.ui, multiDeck, { kind: "key", key: "1" }, { readOnly: false, cols: 80 });
    const step2Sub = reduceUiEvent(step2Sel.ui, multiDeck, { kind: "activate" }, { readOnly: false, cols: 80 });
    expect(step2Sub.commands).toEqual([
      { kind: "question-answer", id: "q-step", answers: { "Env?": "Prod", "Checks?": "Unit" } },
    ]);
    const mCmd = step2Sub.commands[0] as Extract<import("../src/tui/types").TuiCommand, { kind: "question-answer" }>;
    expect(validateAnswers(twoQs, mCmd.answers, mCmd.other)).toEqual({
      answers: { "Env?": "Prod", "Checks?": "Unit" },
    });
  });

  test("mouse-click matches hitboxes and prevents click-through behind modals", () => {
    const deck = setupDeck();
    let ui = syncUiWithDeck(createUiState(), deck, { readOnly: false });
    const hitboxes: Hitbox[] = [
      { x1: 2, y1: 2, x2: 12, y2: 2, target: { kind: "page", pageId: "keys" } },
      { x1: 2, y1: 6, x2: 15, y2: 9, target: { kind: "tile", x: 0, y: 1, itemId: "b-run" } },
    ];

    // Click tile b-run
    const tileRes = reduceUiEvent(ui, deck, { kind: "mouse-click", x: 5, y: 7 }, { readOnly: false, cols: 80, hitboxes });
    expect(tileRes.ui.cursorX).toBe(0);
    expect(tileRes.ui.cursorY).toBe(1);
    expect(tileRes.commands).toEqual([{ kind: "press", pageId: "overview", itemId: "b-run" }]);

    // Click page tab
    const pageRes = reduceUiEvent(ui, deck, { kind: "mouse-click", x: 4, y: 2 }, { readOnly: false, cols: 80, hitboxes });
    expect(pageRes.ui.activePageId).toBe("keys");

    // Modal blocks underlying tile click, only modal-action works
    const modalUi = { ...ui, modal: { kind: "help" as const } };
    const blocked = reduceUiEvent(modalUi, deck, { kind: "mouse-click", x: 5, y: 7 }, { readOnly: false, cols: 80, hitboxes });
    expect(blocked.commands).toEqual([]);
    expect(blocked.ui.modal.kind).toBe("help");

    const modalCloseHitboxes: Hitbox[] = [...hitboxes, { x1: 30, y1: 15, x2: 40, y2: 15, target: { kind: "modal-action", key: "esc" } }];
    const closed = reduceUiEvent(modalUi, deck, { kind: "mouse-click", x: 35, y: 15 }, { readOnly: false, cols: 80, hitboxes: modalCloseHitboxes });
    expect(closed.ui.modal.kind).toBe("none");
  });

  test("goto switches page once per goto id and p reopens dismissed prompts", () => {
    let deck = setupDeck();
    deck = applyWsMessage(deck, { type: "goto", id: "g1", pageId: "keys", countdown: 0 });
    let ui = syncUiWithDeck(createUiState(), deck, { readOnly: false });
    expect(ui.activePageId).toBe("keys");

    // Manual switch back is not overridden by the same goto id
    ui = reduceUiEvent(ui, deck, { kind: "key", key: "1" }, { readOnly: false, cols: 80 }).ui;
    expect(ui.activePageId).toBe("overview");
    ui = syncUiWithDeck(ui, deck, { readOnly: false });
    expect(ui.activePageId).toBe("overview");

    // Dismissed permission can be reopened with 'p'
    deck = applyWsMessage(deck, {
      type: "permission",
      request: { id: "p9", source: "claude", project: "app", tool: "Bash", summary: "ls", createdAt: 1, expiresAt: 2 },
    });
    ui = syncUiWithDeck(ui, deck, { readOnly: false });
    ui = reduceUiEvent(ui, deck, { kind: "esc" }, { readOnly: false, cols: 80 }).ui;
    expect(ui.modal.kind).toBe("none");
    ui = reduceUiEvent(ui, deck, { kind: "key", key: "p" }, { readOnly: false, cols: 80 }).ui;
    expect(ui.modal).toEqual({ kind: "permission", id: "p9" });
  });

  test("weather normalization fills defaults for partial weather payloads", () => {
    const deck = applyWsMessage(createDeckState(), {
      type: "weather",
      items: { "w-wx": { now: { temp: 24 } } },
    });
    expect(deck.weather["w-wx"]).toMatchObject({
      now: { temp: 24, condition: "", icon: "cloud" },
      daily: [],
      tempUnit: "c",
    });
  });
});
