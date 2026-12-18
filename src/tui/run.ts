import { createWsConnection, parseTuiCliOptions } from "./client";
import { parseTerminalInput } from "./input";
import { renderSnapshot, renderTui } from "./render";
import {
  applyConnectionStatus,
  applyWsMessage,
  createDeckState,
  createUiState,
  parseResultMessage,
  reduceUiEvent,
  resolveActivePage,
  syncUiWithDeck,
} from "./state";
import type { DeckState, Hitbox, TuiCliOptions, TuiUiState } from "./types";

const ENTER_SCREEN = "\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1006h";
const LEAVE_SCREEN = "\x1b[?1006l\x1b[?1000l\x1b[?25h\x1b[?1049l";
const SNAPSHOT_SETTLE_MS = 250;
const SNAPSHOT_TIMEOUT_MS = 5000;

const TUI_USAGE = `Usage: nookdeck tui [options]
       nookdeck view [options]

Options:
  --host <url>       Agent URL or host (default: http://127.0.0.1:7420)
  -p, --port <n>     Agent port (default: NOOKDECK_PORT or 7420)
  --page <id|name>   Initial page to display
  --read-only        Disable actions and prompt responses
  --once             Print a snapshot and exit
  --pin <pin>        Pairing PIN for remote hosts
  --name <label>     Device label when pairing
  --no-color         Disable ANSI color output
  -h, --help         Show this help
`;

function promptPinMasked(hostKey: string, reason?: string): Promise<string | null> {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) { resolve(null); return; }
    if (reason) process.stdout.write(`${reason}\n`);
    process.stdout.write(`Enter pairing PIN for ${hostKey}: `);

    let value = "";
    const wasRaw = Boolean(process.stdin.isRaw);
    process.stdin.setRawMode?.(true);
    process.stdin.resume();

    const finish = (result: string | null) => {
      process.stdin.removeListener("data", onData);
      process.stdin.setRawMode?.(wasRaw);
      if (!wasRaw) process.stdin.pause();
      process.stdout.write("\n");
      resolve(result);
    };

    const onData = (chunk: Buffer | string) => {
      for (const ev of parseTerminalInput(chunk)) {
        if (ev.kind === "quit" || ev.kind === "esc") { finish(null); return; }
        if (ev.kind === "activate") { finish(value.trim()); return; }
        if (ev.kind === "backspace") {
          if (value.length > 0) {
            value = value.slice(0, -1);
            process.stdout.write("\b \b");
          }
          continue;
        }
        if (ev.kind === "key" && ev.key.length === 1) {
          value += ev.key;
          process.stdout.write("*");
        }
      }
    };

    process.stdin.on("data", onData);
  });
}

function pageNeedsProcesses(deck: DeckState, ui: TuiUiState, preferredPage?: string): boolean {
  const page = resolveActivePage(deck.layout, ui.activePageId, preferredPage);
  return Boolean(page?.items.some((it) => it.kind === "widget" && it.widget === "processes"));
}

function runSnapshot(options: TuiCliOptions, useColor: boolean): Promise<number> {
  return new Promise((resolve) => {
    let deck = createDeckState();
    let ui = createUiState();
    let settled = false;
    let layoutSeen = false;
    let lastNotice = "";
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (code: number, errorMsg?: string) => {
      if (settled) return;
      settled = true;
      if (settleTimer) clearTimeout(settleTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      conn.close();
      if (errorMsg) process.stderr.write(`nookdeck tui: ${errorMsg}\n`);
      resolve(code);
    };

    const armTimeout = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      timeoutTimer = setTimeout(() => {
        if (!layoutSeen) finish(1, lastNotice || `Timed out connecting to ${options.target.baseUrl}`);
      }, SNAPSHOT_TIMEOUT_MS);
    };

    const conn = createWsConnection({
      target: options.target,
      name: options.name,
      pin: options.pin,
      once: true,
      promptPin: process.stdin.isTTY
        ? async (reason) => {
            if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = undefined; }
            const pin = await promptPinMasked(options.target.hostKey, reason);
            if (!settled) armTimeout();
            return pin;
          }
        : undefined,
      onStatus: (status, opts) => {
        deck = applyConnectionStatus(deck, status, opts);
        ui = syncUiWithDeck(ui, deck, { readOnly: options.readOnly, preferredPage: options.page });
        if (opts?.notice) lastNotice = opts.notice;
      },
      onMessage: (msg) => {
        deck = applyWsMessage(deck, msg, Date.now());
        ui = syncUiWithDeck(ui, deck, { readOnly: options.readOnly, preferredPage: options.page });
        if (!layoutSeen && deck.layout !== null) {
          layoutSeen = true;
          if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = undefined; }
          if (pageNeedsProcesses(deck, ui, options.page)) {
            conn.sendRaw({ type: "processes", reqId: "tui-proc", sort: "cpu", limit: 6 });
          }
          settleTimer = setTimeout(() => {
            const snap = renderSnapshot(deck, ui, {
              cols: process.stdout.columns || 80,
              color: useColor,
              readOnly: options.readOnly,
              now: Date.now(),
            });
            process.stdout.write(snap + "\n");
            finish(0);
          }, SNAPSHOT_SETTLE_MS);
        }
      },
      onError: (err) => {
        if (layoutSeen) {
          const snap = renderSnapshot(deck, ui, {
            cols: process.stdout.columns || 80,
            color: useColor,
            readOnly: options.readOnly,
            now: Date.now(),
          });
          process.stdout.write(snap + "\n");
          finish(0);
          return;
        }
        finish(1, err.message);
      },
    });

    armTimeout();
    conn.start();
  });
}

function runInteractive(options: TuiCliOptions, useColor: boolean): Promise<number> {
  return new Promise((resolve) => {
    let deck = createDeckState();
    let ui = createUiState();
    let exited = false;
    let screenActive = false;
    let prompting = false;
    let lastFrame = "";
    let lastHitboxes: Hitbox[] = [];

    const cols = () => process.stdout.columns || 80;
    const rows = () => process.stdout.rows || 24;

    const enterScreen = () => {
      if (screenActive || exited) return;
      screenActive = true;
      lastFrame = "";
      process.stdin.on("data", onData);
      process.stdin.setRawMode?.(true);
      process.stdin.resume();
      process.stdout.write(ENTER_SCREEN);
    };

    const leaveScreen = () => {
      if (!screenActive) return;
      screenActive = false;
      process.stdin.removeListener("data", onData);
      process.stdin.setRawMode?.(false);
      process.stdin.pause();
      process.stdout.write(LEAVE_SCREEN);
    };

    const renderNow = () => {
      if (!screenActive || exited || prompting) return;
      const out = renderTui(deck, ui, {
        cols: cols(),
        rows: rows(),
        color: useColor,
        readOnly: options.readOnly,
        now: Date.now(),
      });
      lastHitboxes = out.hitboxes;
      if (out.frame === lastFrame) return;
      lastFrame = out.frame;
      const prefix = out.frame.startsWith("\x1b[H") || out.frame.startsWith("\x1b[2J") ? "" : "\x1b[H";
      process.stdout.write(prefix + out.frame);
    };

    const onData = (chunk: Buffer | string) => {
      if (exited || prompting) return;
      const events = parseTerminalInput(chunk);
      const now = Date.now();
      let dirty = false;
      for (const ev of events) {
        const res = reduceUiEvent(ui, deck, ev, {
          readOnly: options.readOnly,
          cols: cols(),
          hitboxes: lastHitboxes,
          now,
        });
        if (res.ui !== ui) {
          ui = res.ui;
          dirty = true;
        }
        for (const cmd of res.commands) {
          if (cmd.kind === "quit") {
            shutdown(0);
            return;
          }
          if (cmd.kind === "reconnect") {
            conn.reconnect();
            dirty = true;
            continue;
          }
          if (!options.readOnly) {
            conn.sendCommand(cmd);
          }
        }
      }
      if (dirty) renderNow();
    };

    const onResize = () => {
      if (!screenActive || exited || prompting) return;
      lastFrame = "";
      process.stdout.write("\x1b[2J");
      renderNow();
    };

    const onSignal = () => shutdown(0);
    let tickCount = 0;
    const maybePollProcesses = () => {
      if (deck.status === "online" && pageNeedsProcesses(deck, ui, options.page)) {
        conn.sendRaw({ type: "processes", reqId: "tui-proc", sort: "cpu", limit: 6 });
      }
    };
    const tickTimer = setInterval(() => {
      tickCount++;
      if (tickCount % 3 === 0) maybePollProcesses();
      renderNow();
    }, 1000);

    const shutdown = (code: number, errorMsg?: string) => {
      if (exited) return;
      exited = true;
      clearInterval(tickTimer);
      process.stdin.removeListener("data", onData);
      process.stdout.removeListener("resize", onResize);
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
      conn.close();
      leaveScreen();
      if (errorMsg) process.stderr.write(`nookdeck tui: ${errorMsg}\n`);
      resolve(code);
    };

    const conn = createWsConnection({
      target: options.target,
      name: options.name,
      pin: options.pin,
      once: false,
      promptPin: async (reason) => {
        prompting = true;
        leaveScreen();
        try {
          const pin = await promptPinMasked(options.target.hostKey, reason);
          prompting = false;
          if (!exited && pin) {
            enterScreen();
            renderNow();
          }
          return pin;
        } finally {
          prompting = false;
        }
      },
      onStatus: (status, opts) => {
        deck = applyConnectionStatus(deck, status, opts);
        ui = syncUiWithDeck(ui, deck, { readOnly: options.readOnly, preferredPage: options.page });
        if ((status === "connecting" || status === "online") && !prompting && !screenActive) {
          enterScreen();
        }
        renderNow();
      },
      onMessage: (msg) => {
        const now = Date.now();
        const hadLayout = deck.layout !== null;
        deck = applyWsMessage(deck, msg, now);
        ui = syncUiWithDeck(ui, deck, { readOnly: options.readOnly, preferredPage: options.page });
        if (!hadLayout && deck.layout !== null) maybePollProcesses();
        const result = parseResultMessage(msg);
        if (result) {
          ui = {
            ...ui,
            toast: result.ok
              ? { text: "Action sent", ok: true, at: now }
              : { text: result.error ?? "Action failed", ok: false, at: now },
          };
        }
        renderNow();
      },
      onError: (err) => {
        shutdown(1, err.message);
      },
    });

    process.stdout.on("resize", onResize);
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);

    conn.start();
  });
}

export async function runTui(argv: string[]): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(TUI_USAGE);
    return 0;
  }
  let options: TuiCliOptions;
  try {
    options = parseTuiCliOptions(argv);
  } catch (err: any) {
    process.stderr.write(`nookdeck tui: ${err?.message ?? String(err)}\n`);
    return 1;
  }

  const useColor = options.color && !!process.stdout.isTTY;
  if (options.once || !process.stdout.isTTY) {
    return runSnapshot(options, useColor);
  }
  return runInteractive(options, useColor);
}
