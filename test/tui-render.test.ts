import { describe, expect, test } from "bun:test";
import { renderSnapshot, renderTui, stripAnsi } from "../src/tui/render";
import { applyWsMessage, createDeckState, createUiState, reduceUiEvent, syncUiWithDeck } from "../src/tui/state";
import type { DeckState, Layout } from "../src/tui/types";

function buildRichDeck(now: number): DeckState {
  const layout: Layout = {
    version: 1,
    pages: [
      {
        id: "p1",
        name: "System",
        columns: 4,
        rows: 4,
        items: [
          { id: "w-clock", kind: "widget", widget: "clock", x: 0, y: 0, w: 2, h: 1, clock: { timeZone: "UTC", label: "UTC" } },
          { id: "w-cpu", kind: "widget", widget: "cpu", x: 2, y: 0 },
          { id: "w-gpu", kind: "widget", widget: "gpu", x: 3, y: 0 },
          { id: "w-mem", kind: "widget", widget: "memory", x: 0, y: 1 },
          { id: "w-up", kind: "widget", widget: "uptime", x: 1, y: 1 },
          { id: "w-load", kind: "widget", widget: "load", x: 2, y: 1 },
          { id: "w-net", kind: "widget", widget: "network", x: 3, y: 1 },
          { id: "w-np", kind: "widget", widget: "nowplaying", x: 0, y: 2, w: 2, h: 1 },
          { id: "w-q", kind: "widget", widget: "quota", provider: "claude", x: 2, y: 2 },
          { id: "w-sess", kind: "widget", widget: "sessions", x: 3, y: 2 },
          { id: "w-cam", kind: "widget", widget: "entity", x: 0, y: 3, entity: { id: "camera.front_door", name: "Porch" } },
          { id: "w-wx", kind: "widget", widget: "weather", x: 1, y: 3 },
          { id: "w-val", kind: "widget", widget: "value", x: 2, y: 3, push: { key: "builds", label: "Builds" } },
          { id: "b-snd", kind: "button", label: "Chime", x: 3, y: 3, action: { type: "sound", sound: "snd:bell", on: "phone" } },
        ],
      },
      {
        id: "p2",
        name: "Plugins",
        columns: 4,
        rows: 3,
        items: [
          { id: "w-notes", kind: "widget", widget: "notifications", x: 0, y: 0 },
          { id: "w-onair", kind: "widget", widget: "onair", x: 1, y: 0, action: { type: "onair" } },
          { id: "pl-card", kind: "widget", widget: "plugin", x: 2, y: 0, w: 2, h: 2, plugin: { id: "dev.p", widget: "card" } },
          { id: "pl-stat", kind: "widget", widget: "plugin", x: 0, y: 1, plugin: { id: "dev.p", widget: "stat" } },
          { id: "pl-gauge", kind: "widget", widget: "plugin", x: 1, y: 1, plugin: { id: "dev.p", widget: "gauge" } },
          { id: "pl-text", kind: "widget", widget: "plugin", x: 0, y: 2, plugin: { id: "dev.p", widget: "text" } },
          { id: "pl-list", kind: "widget", widget: "plugin", x: 1, y: 2, plugin: { id: "dev.p", widget: "list" } },
          { id: "pl-chart", kind: "widget", widget: "plugin", x: 2, y: 2, plugin: { id: "dev.p", widget: "chart" } },
          { id: "pl-status", kind: "widget", widget: "plugin", x: 3, y: 2, plugin: { id: "dev.p", widget: "status" } },
        ],
      },
    ],
  };

  let d = createDeckState();
  d = applyWsMessage(d, { type: "hello", local: true });
  d = applyWsMessage(d, { type: "layout", layout });
  for (const pct of [20, 45, 70, 55]) {
    d = applyWsMessage(d, {
      type: "stats",
      stats: {
        cpu: pct,
        memUsed: 8 * 1024 ** 3,
        memTotal: 16 * 1024 ** 3,
        uptime: 9000,
        load: [1.5, 1.2, 0.9],
        loadKind: "loadavg",
        time: now,
        host: "mac",
        net: { rx: 20480, tx: 4096 },
        volume: { level: 65, muted: false },
        gpu: { util: pct, temp: 58, name: "M3" },
        ncpu: 8,
      },
    });
  }
  d = applyWsMessage(d, {
    type: "media",
    media: { app: "Spotify", title: "Midnight City", artist: "M83", album: "Hurry Up", playing: true, position: 62, duration: 243 },
  });
  d = applyWsMessage(d, {
    type: "ai",
    ai: {
      providers: [
        { id: "claude", name: "Claude", plan: "Max", updatedAt: now, windows: [{ id: "five_hour", label: "5h", usedPercent: 42, resetsAt: now + 3600_000 }] },
      ],
      sessions: [{ id: "s1", tool: "claude", project: "nookdeck", title: "TUI", state: "working", updatedAt: now }],
    },
  });
  d = applyWsMessage(d, {
    type: "hass",
    connected: true,
    entities: { "camera.front_door": { state: "idle", name: "Porch", domain: "camera" } },
  });
  d = applyWsMessage(d, {
    type: "weather",
    items: {
      "w-wx": { now: { temp: 22, condition: "Sunny", code: 0, icon: "sun", humidity: 50 }, hourly: [], daily: [{ date: "2026-12-18", min: 16, max: 24, condition: "Sunny", code: 0, icon: "sun" }], source: "open-meteo", location: "SF", units: "metric", tempUnit: "c", updatedAt: now },
    },
  });
  d = applyWsMessage(d, { type: "pushed", key: "builds", value: 12, unit: "ok", sub: "main" }, now - 5000);
  d = applyWsMessage(d, { type: "notifications", items: [{ id: "n1", title: "Deploy finished", level: "info", at: now - 30_000 }] }, now);
  d = applyWsMessage(d, { type: "onair", on: true, since: now - 65_000, sources: ["obs-stream"], mic: { inUse: true, muted: false }, camera: { inUse: false } });
  d = applyWsMessage(d, {
    type: "plugin",
    items: {
      "pl-card": {
        render: "card",
        data: {
          root: {
            t: "col",
            children: [
              { t: "ticker", symbol: "BTC", price: "$95k", change: "+2.1%", points: [90, 92, 95] },
              { t: "button", label: "Refresh", action: "refresh" },
            ],
          },
        },
      },
      "pl-stat": { render: "stat", data: { label: "Stars", value: 420, delta: 5, points: [400, 410, 420] } },
      "pl-gauge": { render: "gauge", data: { label: "Battery", value: 78 } },
      "pl-text": { render: "text", data: { title: "Note", body: "All systems green" } },
      "pl-list": { render: "list", data: { items: [{ title: "PR #1", value: "merged" }] } },
      "pl-chart": { render: "chart", data: { label: "RPS", unit: "/s", points: [10, 20, 35, 30] } },
      "pl-status": { render: "status", data: { state: "ok", label: "Healthy", detail: "200 OK" } },
    },
  });
  return d;
}

describe("renderTui & renderSnapshot", () => {
  test("renders grid mode with spans, box-drawing, bars, sparklines, placeholders, and zero ANSI when color:false", () => {
    const now = 1_766_000_000_000;
    const deck = buildRichDeck(now);
    const ui = syncUiWithDeck(createUiState(), deck, { readOnly: false });

    const out = renderTui(deck, ui, { cols: 100, rows: 32, color: false, readOnly: false, now });
    expect(out.mode).toBe("grid");
    expect(out.frame).not.toContain("\x1b");
    expect(out.frame).toContain("╭");
    expect(out.frame).toContain("╮");
    expect(out.frame).toContain("╰");
    expect(out.frame).toContain("╯");
    expect(out.frame).toContain("█");
    expect(out.frame).toContain("░");
    expect(out.frame).toMatch(/[▁▂▃▄▅▆▇█]/);
    expect(out.frame).toContain("Midnight City");
    expect(out.frame).toContain("Claude");
    expect(out.frame).toContain("[camera image]");
    expect(out.frame).toContain("[phone audio]");
    expect(out.frame).toContain("SF");
    expect(out.frame).toContain("12ok");
    expect(out.hitboxes.some((h) => h.target.kind === "tile" && h.target.itemId === "w-clock")).toBe(true);
    expect(out.hitboxes.some((h) => h.target.kind === "page" && h.target.pageId === "p2")).toBe(true);

    // Color mode adds ANSI escapes and stripAnsi preserves exact visual layout
    const colored = renderTui(deck, ui, { cols: 100, rows: 32, color: true, readOnly: false, now });
    expect(colored.frame).toContain("\x1b[");
    expect(stripAnsi(colored.frame)).toBe(out.frame);
  });

  test("renders page 2 plugins (card, stat, gauge, text, list, chart, status), notifications, and onair", () => {
    const now = 1_766_000_000_000;
    const deck = buildRichDeck(now);
    const ui = syncUiWithDeck(createUiState(), deck, { readOnly: false, preferredPage: "Plugins" });

    const snap = renderSnapshot(deck, ui, { cols: 96, color: false, readOnly: false, now });
    expect(snap).toContain("ON AIR");
    expect(snap).toContain("Deploy finished");
    expect(snap).toContain("BTC $95k");
    expect(snap).toContain("[Refresh]");
    expect(snap).toContain("420 (+5)");
    expect(snap).toContain("78%");
    expect(snap).toContain("All systems green");
    expect(snap).toContain("PR #1 merged");
    expect(snap).toContain("RPS 30/s");
    expect(snap).toContain("[OK] Healthy");
  });

  test("falls back to list mode when cols < page.columns * 9", () => {
    const now = 1_766_000_000_000;
    const deck = buildRichDeck(now);
    const ui = syncUiWithDeck(createUiState(), deck, { readOnly: false });

    const out = renderTui(deck, ui, { cols: 34, rows: 20, color: false, readOnly: true, now });
    expect(out.mode).toBe("list");
    expect(out.frame).toContain("RO");
    expect(out.frame).toContain("> ");
    expect(out.frame).toContain("[phone audio]");
  });

  test("renders centered modals with clickable hitboxes that round-trip with reduceUiEvent", () => {
    const now = 1_766_000_000_000;
    let deck = buildRichDeck(now);
    deck = applyWsMessage(deck, {
      type: "permission",
      request: { id: "perm-1", source: "claude", project: "nookdeck", tool: "Bash", summary: "bun test", risk: "low", createdAt: now, expiresAt: now + 50_000 },
    });

    const ui = syncUiWithDeck(createUiState(), deck, { readOnly: false });
    const out = renderTui(deck, ui, { cols: 80, rows: 24, color: false, readOnly: false, now });
    expect(out.frame).toContain("Permission Request");
    expect(out.frame).toContain("[y Allow]");
    expect(out.frame).toContain("[n Deny]");

    const allowHb = out.hitboxes.find((h) => h.target.kind === "modal-action" && h.target.key === "allow");
    expect(allowHb).toBeDefined();
    const res = reduceUiEvent(
      ui,
      deck,
      { kind: "mouse-click", x: allowHb!.x1, y: allowHb!.y1 },
      { readOnly: false, cols: 80, hitboxes: out.hitboxes, now },
    );
    expect(res.commands).toEqual([{ kind: "permission-answer", id: "perm-1", decision: "allow" }]);
  });

  test("renders question, media, entity, plugin, help, notifications, and non-online states", () => {
    const now = 1_766_000_000_000;
    let deck = buildRichDeck(now);

    // Pair screen
    const pairDeck = applyWsMessage(deck, { type: "pair-revoked" });
    const pairFrame = renderSnapshot(pairDeck, createUiState(), { cols: 60, color: false, readOnly: false, now });
    expect(pairFrame).toContain("Pairing Required");

    // Question modal
    deck = applyWsMessage(deck, {
      type: "question",
      request: {
        id: "q1",
        project: "nookdeck",
        questions: [{ question: "Deploy target?", options: [{ label: "Staging" }, { label: "Prod" }] }],
        createdAt: now,
        expiresAt: now + 50_000,
      },
    });
    const qUi = syncUiWithDeck(createUiState(), deck, { readOnly: false });
    const qOut = renderTui(deck, qUi, { cols: 80, rows: 24, color: false, readOnly: false, now });
    expect(qOut.frame).toContain("Deploy target?");
    expect(qOut.frame).toContain("1. Staging");
    expect(qOut.hitboxes.some((h) => h.target.kind === "modal-action" && h.target.key === "opt:0")).toBe(true);

    // Media modal
    const mediaOut = renderTui(deck, { ...qUi, modal: { kind: "media" } }, { cols: 80, rows: 24, color: false, readOnly: false, now });
    expect(mediaOut.frame).toContain("Media & Volume");
    expect(mediaOut.frame).toContain("65%");

    // Entity modal
    const entOut = renderTui(
      deck,
      { ...qUi, modal: { kind: "entity", pageId: "p1", itemId: "w-cam" } },
      { cols: 80, rows: 24, color: false, readOnly: false, now },
    );
    expect(entOut.frame).toContain("Entity Control");
    expect(entOut.frame).toContain("[camera image]");

    // Plugin modal
    const plOut = renderTui(
      deck,
      { ...qUi, modal: { kind: "plugin", pageId: "p2", itemId: "pl-card", selectedAction: 0 } },
      { cols: 80, rows: 24, color: false, readOnly: false, now },
    );
    expect(plOut.frame).toContain("Plugin Actions");
    expect(plOut.frame).toContain("Refresh");

    // Help & Notifications modals
    const helpOut = renderTui(deck, { ...qUi, modal: { kind: "help" } }, { cols: 80, rows: 24, color: false, readOnly: false, now });
    expect(helpOut.frame).toContain("Help & Keybindings");
    const notesOut = renderTui(deck, { ...qUi, modal: { kind: "notifications" } }, { cols: 80, rows: 24, color: false, readOnly: false, now });
    expect(notesOut.frame).toContain("Notifications (1)");
  });

  test("renders live processes widget rows and big clock on tall cards", () => {
    const now = 1_766_000_000_000;
    let deck = createDeckState();
    deck = applyWsMessage(deck, {
      type: "layout",
      layout: {
        version: 1,
        pages: [
          {
            id: "p1",
            name: "Main",
            columns: 4,
            rows: 2,
            items: [
              { id: "c1", kind: "widget", widget: "clock", x: 0, y: 0, w: 2, h: 2, clock: { timeZone: "UTC", label: "UTC" } },
              { id: "pr", kind: "widget", widget: "processes", x: 2, y: 0, w: 2, h: 2 },
            ],
          },
        ],
      },
    });
    deck = applyWsMessage(deck, {
      type: "processes",
      processes: [
        { pid: 101, name: "bun", cpu: 42.3, mem: 1024 },
        { pid: 102, name: "node", cpu: 8.4, mem: 512 },
      ],
    });
    const ui = syncUiWithDeck(createUiState(), deck, { readOnly: false });
    const out = renderTui(deck, ui, { cols: 80, rows: 24, color: false, readOnly: false, now });
    expect(out.mode).toBe("grid");
    expect(out.frame).toContain("▀");
    expect(out.frame).toContain("bun");
    expect(out.frame).toContain("42%");
    expect(out.frame).toContain("node");
    expect(out.frame).toContain("8.4%");
  });
});
