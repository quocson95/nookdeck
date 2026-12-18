import { elapsed, liveView, onAirView } from "../../web/deck/src/live-logic";
import type { QuotaOptions } from "../config";
import type { CardNode } from "../plugins/card";
import {
  clamp,
  extractCardButtons,
  findTileAt,
  isGridMode,
  itemBounds,
  resolveActivePage,
  sortedPageItems,
} from "./state";
import type {
  AiSnapshot,
  DeckState,
  Hitbox,
  Item,
  Page,
  PhoneEntity,
  RenderOutput,
  TuiPluginSlot,
  TuiUiState,
  WeatherData,
} from "./types";

type Tone = "default" | "muted" | "accent" | "ok" | "warn" | "bad" | "cursor";
type Rgb = readonly [number, number, number];

interface Cell {
  ch: string;
  tone: Tone;
  bold: boolean;
  rev: boolean;
  fg?: Rgb;
  bg?: Rgb;
}

interface TextLine {
  text: string;
  tone?: Tone;
  bold?: boolean;
  fg?: Rgb;
  center?: boolean;
}

const BAR_FULL = "█";
const BAR_EMPTY = "░";
const SPARK_BLOCKS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const;

const BG_CANVAS: Rgb = [13, 17, 23];
const BG_BAR: Rgb = [22, 27, 34];
const BG_CARD: Rgb = [20, 26, 35];
const BG_CARD_FOCUSED: Rgb = [31, 41, 55];
const BG_MODAL: Rgb = [24, 30, 41];

const TONE_RGB: Record<Tone, Rgb> = {
  default: [230, 237, 243],
  muted: [125, 133, 144],
  accent: [88, 166, 255],
  ok: [63, 185, 80],
  warn: [210, 153, 34],
  bad: [248, 81, 73],
  cursor: [121, 192, 255],
};

function parseHexColor(hex: string | undefined): Rgb | undefined {
  if (!hex) return undefined;
  const s = hex.trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{3}$/.test(s)) {
    return [
      parseInt(s[0]! + s[0]!, 16),
      parseInt(s[1]! + s[1]!, 16),
      parseInt(s[2]! + s[2]!, 16),
    ];
  }
  if (/^[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(s)) {
    return [
      parseInt(s.slice(0, 2), 16),
      parseInt(s.slice(2, 4), 16),
      parseInt(s.slice(4, 6), 16),
    ];
  }
  return undefined;
}

function mixRgb(a: Rgb, b: Rgb, t: number): Rgb {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ];
}

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

function isWideCodePoint(cp: number): boolean {
  if (cp < 0x1100) return false;
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

function isZeroWidthCodePoint(cp: number): boolean {
  return (
    cp === 0x200d ||
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0x200b && cp <= 0x200f)
  );
}

function charDisplayWidth(ch: string): number {
  const cp = ch.codePointAt(0);
  if (cp === undefined || cp < 0x20 || cp === 0x7f) return 0;
  if (isZeroWidthCodePoint(cp)) return 0;
  return isWideCodePoint(cp) ? 2 : 1;
}

function displayWidth(text: string): number {
  let w = 0;
  for (const ch of text) w += charDisplayWidth(ch);
  return w;
}

function truncateDisplay(text: string, maxW: number): string {
  if (maxW <= 0) return "";
  if (displayWidth(text) <= maxW) return text;
  if (maxW === 1) {
    for (const ch of text) {
      const cw = charDisplayWidth(ch);
      if (cw === 1) return ch;
      if (cw === 2) return "…";
    }
    return "";
  }
  let out = "";
  let w = 0;
  for (const ch of text) {
    const cw = charDisplayWidth(ch);
    if (w + cw > maxW - 1) break;
    out += ch;
    w += cw;
  }
  return out + "…";
}

function sgrFor(cell: Cell): string {
  const codes: string[] = [];
  if (cell.bold) codes.push("1");
  if (cell.rev) codes.push("7");
  const fg = cell.fg ?? TONE_RGB[cell.tone];
  codes.push(`38;2;${fg[0]};${fg[1]};${fg[2]}`);
  if (cell.bg) {
    codes.push(`48;2;${cell.bg[0]};${cell.bg[1]};${cell.bg[2]}`);
  }
  return `\x1b[${codes.join(";")}m`;
}

class Canvas {
  readonly cols: number;
  readonly rows: number;
  private grid: Cell[][];

  constructor(cols: number, rows: number) {
    this.cols = Math.max(1, cols);
    this.rows = Math.max(1, rows);
    this.grid = Array.from({ length: this.rows }, (): Cell[] =>
      Array.from({ length: this.cols }, (): Cell => ({ ch: " ", tone: "default", bold: false, rev: false, bg: BG_CANVAS })),
    );
  }

  setCell(x: number, y: number, ch: string, tone: Tone = "default", bold = false, rev = false, fg?: Rgb, bg?: Rgb): void {
    if (x < 0 || x >= this.cols || y < 0 || y >= this.rows) return;
    const prevBg = this.grid[y]![x]!.bg;
    this.grid[y]![x] = { ch, tone, bold, rev, ...(fg ? { fg } : {}), bg: bg ?? prevBg };
  }

  write(
    x: number,
    y: number,
    text: string,
    maxW = this.cols - x,
    opts: { tone?: Tone; bold?: boolean; rev?: boolean; fg?: Rgb; bg?: Rgb } = {},
  ): number {
    if (y < 0 || y >= this.rows || maxW <= 0 || x >= this.cols) return 0;
    const clipped = truncateDisplay(text, Math.min(maxW, this.cols - x));
    const tone = opts.tone ?? "default";
    const bold = opts.bold ?? false;
    const rev = opts.rev ?? false;
    let cx = x;
    for (const ch of clipped) {
      const cw = charDisplayWidth(ch);
      if (cw === 0) continue;
      if (cx + cw > this.cols) break;
      if (cx >= 0) {
        const bg = opts.bg ?? this.grid[y]![cx]!.bg;
        this.grid[y]![cx] = { ch, tone, bold, rev, ...(opts.fg ? { fg: opts.fg } : {}), bg };
        if (cw === 2 && cx + 1 < this.cols) {
          this.grid[y]![cx + 1] = { ch: "", tone, bold, rev, ...(opts.fg ? { fg: opts.fg } : {}), bg };
        }
      }
      cx += cw;
    }
    return cx - x;
  }

  fillRect(x: number, y: number, w: number, h: number, ch = " ", tone: Tone = "default", bg?: Rgb): void {
    const xEnd = Math.min(this.cols, x + w);
    const yEnd = Math.min(this.rows, y + h);
    for (let ry = Math.max(0, y); ry < yEnd; ry++) {
      for (let rx = Math.max(0, x); rx < xEnd; rx++) {
        this.grid[ry]![rx] = { ch, tone, bold: false, rev: false, bg: bg ?? BG_CANVAS };
      }
    }
  }

  drawBox(
    x: number,
    y: number,
    w: number,
    h: number,
    tone: Tone = "accent",
    bold = false,
    opts: { fg?: Rgb; bg?: Rgb; title?: string; titleFg?: Rgb; titleBold?: boolean } = {},
  ): void {
    if (w < 2 || h < 2) return;
    const x2 = x + w - 1;
    const y2 = y + h - 1;
    const fg = opts.fg;
    const bg = opts.bg;
    this.setCell(x, y, "╭", tone, bold, false, fg, bg);
    this.setCell(x2, y, "╮", tone, bold, false, fg, bg);
    this.setCell(x, y2, "╰", tone, bold, false, fg, bg);
    this.setCell(x2, y2, "╯", tone, bold, false, fg, bg);
    for (let rx = x + 1; rx < x2; rx++) {
      this.setCell(rx, y, "─", tone, bold, false, fg, bg);
      this.setCell(rx, y2, "─", tone, bold, false, fg, bg);
    }
    for (let ry = y + 1; ry < y2; ry++) {
      this.setCell(x, ry, "│", tone, bold, false, fg, bg);
      this.setCell(x2, ry, "│", tone, bold, false, fg, bg);
    }
    if (opts.title && w >= 6) {
      const label = ` ${truncateDisplay(opts.title, Math.max(1, w - 5))} `;
      this.write(x + 2, y, label, w - 4, {
        tone,
        bold: opts.titleBold ?? bold,
        fg: opts.titleFg ?? fg,
        bg,
      });
    }
  }

  render(color: boolean): string {
    const lines: string[] = [];
    for (let y = 0; y < this.rows; y++) {
      const row = this.grid[y]!;
      if (!color) {
        let s = "";
        for (let x = 0; x < this.cols; x++) s += row[x]!.ch;
        lines.push(s);
        continue;
      }
      let out = "";
      let activeSgr = "";
      for (let x = 0; x < this.cols; x++) {
        const cell = row[x]!;
        if (cell.ch === "") continue;
        const nextSgr = sgrFor(cell);
        if (nextSgr !== activeSgr) {
          if (activeSgr) out += "\x1b[0m";
          if (nextSgr) out += nextSgr;
          activeSgr = nextSgr;
        }
        out += cell.ch;
      }
      if (activeSgr) out += "\x1b[0m";
      lines.push(out);
    }
    return lines.join("\n");
  }
}

function renderBar(ratio: number, width: number): string {
  const w = Math.max(2, width);
  const clamped = clamp(Number.isFinite(ratio) ? ratio : 0, 0, 1);
  const filled = Math.round(clamped * w);
  return BAR_FULL.repeat(filled) + BAR_EMPTY.repeat(w - filled);
}

function renderSparkline(points: readonly number[], width: number, range?: [number, number]): string {
  if (width <= 0 || points.length === 0) return "";
  const slice = points.slice(-width);
  let min = range ? range[0] : Math.min(...slice);
  let max = range ? range[1] : Math.max(...slice);
  if (!Number.isFinite(min)) min = 0;
  if (!Number.isFinite(max)) max = min;
  const span = max - min;
  return slice
    .map((v) => {
      if (!Number.isFinite(v)) return SPARK_BLOCKS[0];
      if (span <= 0) return v <= 0 ? SPARK_BLOCKS[0] : SPARK_BLOCKS[3];
      const norm = clamp((v - min) / span, 0, 1);
      const idx = Math.min(SPARK_BLOCKS.length - 1, Math.floor(norm * (SPARK_BLOCKS.length - 0.001)));
      return SPARK_BLOCKS[idx]!;
    })
    .join("");
}

function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0B";
  if (bytes < 1024) return `${Math.round(bytes)}B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1)}K`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)}M`;
  const gb = mb / 1024;
  if (gb < 1024) return `${gb >= 100 ? Math.round(gb) : gb.toFixed(1)}G`;
  const tb = gb / 1024;
  return `${tb.toFixed(1)}T`;
}

function fmtRate(bytesPerSec: number): string {
  return `${fmtBytes(bytesPerSec)}/s`;
}

function fmtUptime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

function fmtDuration(seconds: number): string {
  const s = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

function fmtRelTime(at: number, now: number): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 10) return "now";
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

function fmtCountdown(targetMs: number, now: number): string {
  const diffS = Math.max(0, Math.floor((targetMs - now) / 1000));
  if (diffS < 60) return `${diffS}s`;
  const m = Math.floor(diffS / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h${m % 60 ? `${m % 60}m` : ""}`;
  const d = Math.floor(h / 24);
  return `${d}d${h % 24 ? `${h % 24}h` : ""}`;
}

function formatClockParts(now: number, timeZone: string | undefined, hour12: boolean, seconds: boolean): { time: string; date: string } {
  const d = new Date(now);
  try {
    const time = new Intl.DateTimeFormat("en-US", {
      ...(timeZone ? { timeZone } : {}),
      hour: "2-digit",
      minute: "2-digit",
      ...(seconds ? { second: "2-digit" } : {}),
      hour12,
    }).format(d);
    const date = new Intl.DateTimeFormat("en-US", {
      ...(timeZone ? { timeZone } : {}),
      weekday: "short",
      month: "short",
      day: "numeric",
    }).format(d);
    return { time, date };
  } catch {
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    const ss = String(d.getSeconds()).padStart(2, "0");
    return {
      time: seconds ? `${hh}:${mm}:${ss}` : `${hh}:${mm}`,
      date: d.toDateString().slice(0, 10),
    };
  }
}

function isEntityActive(ent: PhoneEntity): boolean {
  const s = ent.state.toLowerCase();
  return s === "on" || s === "playing" || s === "open" || s === "opening" || s === "heat" || s === "heating" || s === "cool" || s === "cooling" || s === "cleaning";
}

function formatEntityValue(ent: PhoneEntity): string {
  const a = ent.attrs ?? {};
  if (ent.domain === "light" && ent.state === "on" && typeof a.brightness === "number") {
    return `on ${Math.round((a.brightness / 255) * 100)}%`;
  }
  if (ent.domain === "climate") {
    const temp = typeof a.temperature === "number" ? `${a.temperature}°` : "";
    const cur = typeof a.current_temperature === "number" ? `(${a.current_temperature}°)` : "";
    return `${ent.state}${temp ? " " + temp : ""}${cur ? " " + cur : ""}`;
  }
  if (ent.domain === "cover" && typeof a.current_position === "number") {
    return `${ent.state} ${a.current_position}%`;
  }
  if (ent.domain === "fan" && ent.state === "on" && typeof a.percentage === "number") {
    return `on ${a.percentage}%`;
  }
  return ent.unit ? `${ent.state}${ent.unit}` : ent.state;
}

function cardTone(t: string | undefined): Tone {
  switch (t) {
    case "muted":
      return "muted";
    case "accent":
      return "accent";
    case "ok":
      return "ok";
    case "warn":
      return "warn";
    case "bad":
      return "bad";
    default:
      return "default";
  }
}

function flattenCardInline(node: CardNode): string {
  switch (node.t) {
    case "text":
      return node.text;
    case "number":
      return `${node.value}${node.unit ?? ""}`;
    case "pill":
      return `[${node.text}]`;
    case "progress":
      return `${Math.round(node.value * 100)}%`;
    case "ring":
      return `${node.text ?? Math.round(node.value * 100) + "%"}`;
    case "sparkline":
      return renderSparkline(node.points, Math.min(8, node.points.length));
    case "icon":
      return `[${node.name}]`;
    case "image":
      return "[image]";
    case "button":
      return `[${node.active ? "*" : ""}${node.label || node.icon || node.action}]`;
    case "ticker":
      return `${node.symbol} ${node.price}${node.change ? " " + node.change : ""}`;
    case "month":
      return node.month;
    case "week":
      return `${node.start} (${node.events.length})`;
    case "spacer":
      return "";
    case "row":
    case "col":
      return node.children.map(flattenCardInline).filter(Boolean).join(" ");
    default: {
      const _exhaustive: never = node;
      return _exhaustive;
    }
  }
}

function renderCardLines(node: CardNode, width: number, out: TextLine[]): void {
  switch (node.t) {
    case "col": {
      for (const child of node.children) renderCardLines(child, width, out);
      return;
    }
    case "row": {
      const parts = node.children.map(flattenCardInline).filter(Boolean);
      if (parts.length > 0) out.push({ text: parts.join("  ") });
      return;
    }
    case "text":
      out.push({ text: node.text, tone: cardTone(node.tone), bold: node.bold });
      return;
    case "number":
      out.push({ text: `${node.value}${node.unit ?? ""}`, tone: cardTone(node.tone), bold: true });
      return;
    case "pill":
      out.push({ text: `[${node.text}]`, tone: cardTone(node.tone) });
      return;
    case "progress": {
      const pct = Math.round(clamp(node.value, 0, 1) * 100);
      const barW = Math.max(4, width - 5);
      out.push({ text: `${renderBar(node.value, barW)} ${pct}%`, tone: cardTone(node.tone) });
      return;
    }
    case "ring": {
      const pct = Math.round(clamp(node.value, 0, 1) * 100);
      const center = node.text ?? `${pct}%`;
      const barW = Math.max(4, width - center.length - 3);
      out.push({
        text: `${node.label ? node.label + " " : ""}${center} ${renderBar(node.value, barW)}`,
        tone: cardTone(node.tone),
      });
      return;
    }
    case "sparkline":
      out.push({
        text: renderSparkline(node.points, Math.max(4, width)),
        tone: cardTone(node.tone),
      });
      return;
    case "icon":
      out.push({ text: `[${node.name}]`, tone: cardTone(node.tone) });
      return;
    case "image":
      out.push({ text: "[image]", tone: "muted" });
      return;
    case "button":
      out.push({
        text: `[${node.active ? "● " : ""}${node.label || node.icon || node.action}]`,
        tone: node.active ? "accent" : cardTone(node.tone),
        bold: node.active,
      });
      return;
    case "month":
      out.push({ text: `${node.month}${node.marks ? ` (${node.marks.length} marked)` : ""}`, tone: "accent" });
      return;
    case "week": {
      out.push({ text: `Week ${node.start}`, tone: "accent" });
      for (const ev of node.events.slice(0, 3)) {
        out.push({ text: `D${ev.day + 1} ${ev.allDay ? "all-day" : ev.start ?? ""} ${ev.title}`, tone: cardTone(ev.tone) });
      }
      return;
    }
    case "ticker": {
      const spark = node.points && node.points.length > 0 ? " " + renderSparkline(node.points, Math.min(8, Math.max(3, width - 16))) : "";
      out.push({
        text: `${node.symbol} ${node.price}${node.change ? " " + node.change : ""}${spark}`,
        tone: cardTone(node.tone),
        bold: true,
      });
      if (node.name || node.note) {
        out.push({ text: node.note ?? node.name ?? "", tone: "muted" });
      }
      return;
    }
    case "spacer":
      return;
    default: {
      const _exhaustive: never = node;
      return _exhaustive;
    }
  }
}

interface TileRender {
  title: string;
  summary: string;
  lines: TextLine[];
  borderTone: Tone;
}

function renderWeatherLines(wx: WeatherData, width: number, lines: TextLine[]): void {
  const unit = wx.tempUnit.toUpperCase();
  lines.push({ text: `${wx.now.temp}°${unit} ${wx.now.condition}`, bold: true });
  const meta: string[] = [];
  if (wx.now.feels !== undefined) meta.push(`Feels ${wx.now.feels}°`);
  if (wx.now.humidity !== undefined) meta.push(`${wx.now.humidity}%`);
  if (wx.now.wind !== undefined) meta.push(`${wx.now.wind}${wx.now.windUnit ?? "km/h"}`);
  if (wx.now.aqi !== undefined) meta.push(`AQI ${wx.now.aqi}`);
  if (meta.length > 0) lines.push({ text: meta.join(" · "), tone: "muted" });
  if (wx.daily.length > 0) {
    const d0 = wx.daily[0]!;
    lines.push({ text: `H:${d0.max}° L:${d0.min}°${d0.pop !== undefined ? ` ☂${d0.pop}%` : ""}`, tone: "muted" });
  }
  if (wx.daily.length > 1 && width >= 22) {
    const next = wx.daily.slice(1, 3).map((d) => `${d.date.slice(5)} ${d.min}-${d.max}°`).join(" ");
    lines.push({ text: next, tone: "muted" });
  }
}

const BIG_DIGITS: Record<string, readonly [string, string, string]> = {
  "0": ["█▀█", "█ █", "▀▀▀"],
  "1": ["▄█ ", " █ ", "▀▀▀"],
  "2": ["▀▀█", "▄▀▀", "▀▀▀"],
  "3": ["▀▀█", " ▀█", "▀▀▀"],
  "4": ["█ █", "▀▀█", "  ▀"],
  "5": ["█▀▀", "▀▀█", "▀▀▀"],
  "6": ["█▀▀", "█▀█", "▀▀▀"],
  "7": ["▀▀█", "  █", "  ▀"],
  "8": ["█▀█", "█▀█", "▀▀▀"],
  "9": ["█▀█", "▀▀█", "▀▀▀"],
  ":": [" ", "▄", "▀"],
};

function bigClockLines(timeText: string): [string, string, string] | null {
  const rows: [string[], string[], string[]] = [[], [], []];
  for (const ch of timeText) {
    const g = BIG_DIGITS[ch];
    if (!g) return null;
    rows[0].push(g[0]);
    rows[1].push(g[1]);
    rows[2].push(g[2]);
  }
  return [rows[0].join(" "), rows[1].join(" "), rows[2].join(" ")];
}

function twoColLine(left: string, right: string, width: number): string {
  const rw = displayWidth(right);
  const availLeft = Math.max(1, width - rw - 1);
  const l = truncateDisplay(left, availLeft);
  const gap = Math.max(1, width - displayWidth(l) - rw);
  return `${l}${" ".repeat(gap)}${right}`;
}

function renderQuotaLines(
  ai: AiSnapshot | null,
  providerId: string | undefined,
  quotaOpts: QuotaOptions | undefined,
  width: number,
  innerH: number,
  now: number,
  lines: TextLine[],
): { label: string; tone: Tone } {
  const providers = ai?.providers ?? [];
  const provider = providerId ? providers.find((p) => p.id === providerId) : providers[0];
  if (!provider) {
    lines.push({ text: "Waiting for AI data", tone: "muted" });
    return { label: providerId ? providerId.toUpperCase() : "QUOTA", tone: "default" };
  }
  const account = quotaOpts?.account && provider.accounts
    ? provider.accounts.find((a) => a.id === quotaOpts.account)
    : undefined;
  const status = account?.status ?? provider.status;
  const error = account?.error ?? provider.error;
  const windows = account?.windows ?? provider.windows;
  const label = `${provider.name}${provider.plan ? " · " + provider.plan : ""}`;

  if (status === "needs_login") {
    lines.push({ text: "Sign in required", tone: "warn", bold: true });
    return { label, tone: "warn" };
  }
  if (error && windows.length === 0) {
    lines.push({ text: error, tone: "bad" });
    return { label, tone: "bad" };
  }

  let selected = windows;
  if (quotaOpts?.windows === "main") {
    selected = windows.slice(0, 1);
  } else if (Array.isArray(quotaOpts?.windows)) {
    const byId = new Map(windows.map((w) => [w.id, w]));
    selected = quotaOpts.windows.map((id) => byId.get(id)).filter((w): w is NonNullable<typeof w> => !!w);
  }

  if (selected.length === 0) {
    lines.push({ text: "No windows", tone: "muted" });
    return { label, tone: "default" };
  }

  const threeLine = innerH >= selected.length * 3 && width >= 12;
  const twoLine = !threeLine && innerH >= selected.length * 2 && width >= 12;
  let highest = 0;
  for (const w of selected) {
    const pct = w.usedPercent;
    if (pct !== null && pct > highest) highest = pct;
    const pctText = pct !== null ? `${Math.round(pct)}%` : "--";
    const tone: Tone = pct === null ? "muted" : pct >= 90 ? "bad" : pct >= 75 ? "warn" : "ok";
    const resetText =
      quotaOpts?.showReset !== false && w.resetsAt
        ? `↻${fmtCountdown(w.resetsAt, now)}`
        : "";
    if (threeLine) {
      lines.push({ text: w.label, tone: "default", bold: true });
      lines.push({ text: resetText ? twoColLine(pctText, resetText, width) : pctText, tone });
      lines.push({ text: renderBar((pct ?? 0) / 100, width), tone });
    } else if (twoLine) {
      const right = resetText ? `${pctText} ${resetText}` : pctText;
      lines.push({ text: twoColLine(w.label, right, width), tone: "default", bold: true });
      lines.push({ text: renderBar((pct ?? 0) / 100, width), tone });
    } else {
      const barW = Math.max(3, width - Math.min(12, w.label.length + pctText.length + 3));
      lines.push({
        text: `${truncateDisplay(w.label, 8)} ${pctText} ${renderBar((pct ?? 0) / 100, Math.min(10, barW))}${resetText ? ` ${resetText}` : ""}`,
        tone,
      });
    }
  }

  const borderTone: Tone = highest >= 90 ? "bad" : highest >= 75 ? "warn" : "default";
  return { label, tone: borderTone };
}

function renderPluginSlotLines(
  slot: TuiPluginSlot | undefined,
  width: number,
  innerH: number,
  now: number,
  lines: TextLine[],
): { badge?: string; tone: Tone } {
  if (!slot) {
    lines.push({ text: "No plugin data", tone: "muted" });
    return { tone: "default" };
  }
  if ("custom" in slot) {
    if (slot.custom === "error") {
      const d = slot.data as { error?: unknown };
      const err = typeof d.error === "string" && d.error ? d.error : "Error";
      lines.push({ text: `[error] ${err}`, tone: "bad" });
      return { tone: "bad" };
    }
    if (slot.custom === "weather" && "now" in slot.data) {
      renderWeatherLines(slot.data as WeatherData, width, lines);
      return { tone: "default" };
    }
    if (slot.custom === "quota" && "windows" in slot.data) {
      const pq = slot.data as AiSnapshot["providers"][number];
      const res = renderQuotaLines({ providers: [pq], sessions: [] }, undefined, undefined, width, innerH, now, lines);
      return { tone: res.tone };
    }
    lines.push({ text: `[${slot.custom}]`, tone: "muted" });
    return { tone: "default" };
  }

  switch (slot.render) {
    case "stat": {
      const d = slot.data;
      const deltaStr = d.delta !== undefined ? ` (${d.delta >= 0 ? "+" : ""}${d.delta})` : "";
      if (d.label) lines.push({ text: d.label, tone: "muted" });
      lines.push({ text: `${d.value}${d.unit ?? ""}${deltaStr}`, bold: true });
      if (d.points && d.points.length > 0) {
        lines.push({ text: renderSparkline(d.points, Math.max(4, width)), tone: "accent" });
      }
      return { tone: "default" };
    }
    case "gauge": {
      const d = slot.data;
      if (d.label) lines.push({ text: d.label, tone: "muted" });
      const pct = Math.round(d.value);
      lines.push({
        text: `${pct}% ${renderBar(d.value / 100, Math.max(4, width - 5))}`,
        tone: pct >= 85 ? "warn" : "ok",
        bold: true,
      });
      return { tone: "default" };
    }
    case "text": {
      if (slot.data.title) lines.push({ text: slot.data.title, bold: true });
      for (const rawLine of slot.data.body.split(/\r?\n/)) {
        if (rawLine) lines.push({ text: rawLine });
      }
      return { tone: "default" };
    }
    case "list": {
      if (slot.data.items.length === 0) {
        lines.push({ text: "Empty", tone: "muted" });
      } else {
        for (const row of slot.data.items) {
          const right = row.value ? ` ${row.value}` : "";
          const sub = row.subtitle ? ` (${row.subtitle})` : "";
          lines.push({ text: `${row.title}${sub}${right}` });
        }
      }
      return { tone: "default" };
    }
    case "chart": {
      const pts = slot.data.points;
      const latest = pts.length > 0 ? pts[pts.length - 1] : undefined;
      if (slot.data.label || latest !== undefined) {
        lines.push({
          text: `${slot.data.label ?? "Chart"} ${latest !== undefined ? latest : ""}${slot.data.unit ?? ""}`.trim(),
          bold: true,
        });
      }
      lines.push({ text: renderSparkline(pts, Math.max(4, width)), tone: "accent" });
      return { tone: "default" };
    }
    case "image": {
      lines.push({ text: "[plugin image]", tone: "muted" });
      lines.push({ text: slot.data.fit ?? "contain", tone: "muted" });
      return { tone: "default" };
    }
    case "status": {
      const d = slot.data;
      const tag =
        d.state === "ok"
          ? "[OK]"
          : d.state === "warn"
            ? "[WARN]"
            : d.state === "error"
              ? "[ERR]"
              : "[OFF]";
      const tone: Tone =
        d.state === "ok"
          ? "ok"
          : d.state === "warn"
            ? "warn"
            : d.state === "error"
              ? "bad"
              : "muted";
      lines.push({ text: `${tag} ${d.title ?? d.label}`, tone, bold: true });
      if (d.value !== undefined) lines.push({ text: `${d.value}${d.unit ?? ""}` });
      if (d.detail) lines.push({ text: d.detail, tone: "muted" });
      if (d.points && d.points.length > 0) {
        lines.push({ text: renderSparkline(d.points, Math.max(4, width)), tone });
      }
      return { tone };
    }
    case "card": {
      renderCardLines(slot.data.root, width, lines);
      const btns = extractCardButtons(slot.data.root);
      return { badge: btns.length > 0 ? `${btns.length}btn` : undefined, tone: "default" };
    }
    default: {
      const _exhaustive: never = slot;
      return _exhaustive;
    }
  }
}

function buildTileRender(
  item: Item,
  deck: DeckState,
  innerW: number,
  innerH: number,
  now: number,
  focused: boolean,
): TileRender {
  const lines: TextLine[] = [];
  let title = "";
  let borderTone: Tone = focused ? "cursor" : "default";

  if (item.kind === "button") {
    title = item.label || item.id;
    const action = item.action;
    if (action) {
      const live = liveView(action, deck.onair);
      if (live) {
        if (live.state === "live") {
          const timer = live.since !== undefined ? ` ${elapsed(now - live.since)}` : "";
          lines.push({ text: `● LIVE${timer}`, tone: "bad", bold: true, center: true });
          if (!focused) borderTone = "bad";
        } else if (live.state === "muted") {
          lines.push({ text: "● MUTED", tone: "bad", bold: true, center: true });
          if (!focused) borderTone = "bad";
        } else if (live.state === "on") {
          lines.push({ text: "● ON", tone: "ok", bold: true, center: true });
          if (!focused) borderTone = "ok";
        } else {
          lines.push({ text: live.sub ?? "Off", tone: "muted", center: true });
        }
      } else if (action.type === "sound") {
        const key = action.sound.replace(/^snd:/, "");
        const playing = deck.sounds.includes(key);
        if (action.on === "phone") {
          lines.push({ text: "[phone audio]", tone: playing ? "accent" : "muted", center: true });
        } else {
          lines.push({ text: playing ? "♪ Playing" : "♪ Sound", tone: playing ? "ok" : "muted", center: true });
        }
        if (playing && !focused) borderTone = "ok";
      } else if (action.type === "page") {
        const target = resolveActivePage(deck.layout, null, action.page);
        lines.push({ text: `→ ${target?.name ?? action.page}`, tone: "accent", bold: true, center: true });
      } else if (action.type === "hotkey") {
        lines.push({ text: action.keys, tone: "accent", center: true });
      } else if (action.type === "open") {
        lines.push({ text: action.target, tone: "muted", center: true });
      } else if (action.type === "media") {
        lines.push({ text: `media:${action.command}`, tone: "muted", center: true });
      } else if (action.type === "volume") {
        lines.push({ text: `vol:${action.command}`, tone: "muted", center: true });
      } else if (action.type === "hass") {
        lines.push({ text: action.entityId ?? action.service, tone: "muted", center: true });
      } else if (action.type === "macro") {
        lines.push({ text: `macro (${action.steps.length})`, tone: "muted", center: true });
      } else {
        lines.push({ text: action.type, tone: "muted", center: true });
      }
    }
    return {
      title,
      summary: lines[0]?.text ?? "",
      lines,
      borderTone,
    };
  }

  const barW = Math.max(4, innerW);
  const sparkW = Math.max(4, innerW);
  const stats = deck.stats;

  switch (item.widget) {
    case "clock": {
      const cfg = item.clock;
      const primaryTz = cfg?.timeZone ?? cfg?.zones?.[0];
      const parts = formatClockParts(now, primaryTz, Boolean(cfg?.hour12), cfg?.seconds !== false);
      title = cfg?.label ?? (cfg?.style === "world" ? "WORLD" : "CLOCK");
      const rawTime = parts.time.replace(/\s*(AM|PM)$/i, "");
      const ampm = /\b(AM|PM)$/i.exec(parts.time)?.[1] ?? "";
      const bigFull = innerW >= 31 && innerH >= 5 ? bigClockLines(rawTime) : null;
      const bigShort = !bigFull && innerW >= 19 && innerH >= 5 ? bigClockLines(rawTime.slice(0, 5)) : null;
      if (bigFull) {
        lines.push({ text: bigFull[0], tone: "default", bold: true, center: true });
        lines.push({ text: bigFull[1], tone: "default", bold: true, center: true });
        lines.push({ text: bigFull[2], tone: "accent", bold: true, center: true });
        if (cfg?.showDate !== false) {
          lines.push({ text: `${parts.date}${ampm ? ` · ${ampm}` : ""}`, tone: "muted", center: true });
        }
      } else if (bigShort) {
        lines.push({ text: bigShort[0], tone: "default", bold: true, center: true });
        lines.push({ text: bigShort[1], tone: "default", bold: true, center: true });
        lines.push({ text: bigShort[2], tone: "accent", bold: true, center: true });
        const sub = [rawTime.slice(5) ? `${parts.time}` : "", cfg?.showDate !== false ? parts.date : ""].filter(Boolean).join(" · ");
        if (sub) lines.push({ text: sub, tone: "muted", center: true });
      } else {
        lines.push({ text: parts.time, bold: true });
        if (cfg?.showDate !== false) lines.push({ text: parts.date, tone: "muted" });
      }
      if (cfg?.style === "world" && cfg.zones && cfg.zones.length > 0) {
        for (const z of cfg.zones.slice(0, 2)) {
          const zp = formatClockParts(now, z, Boolean(cfg.hour12), false);
          const city = z.split("/").pop()?.replace(/_/g, " ") ?? z;
          lines.push({ text: `${truncateDisplay(city, 7)} ${zp.time}`, tone: "muted" });
        }
      } else if (cfg?.style === "weather") {
        const slot = deck.plugins[item.id];
        if (slot && "custom" in slot && slot.custom === "weather" && "now" in slot.data) {
          const wx = slot.data as WeatherData;
          lines.push({ text: `${wx.now.temp}°${wx.tempUnit.toUpperCase()} ${wx.now.condition}`, tone: "accent", center: Boolean(bigFull || bigShort) });
        }
      }
      break;
    }

    case "cpu": {
      title = stats ? `CPU ${stats.ncpu}c` : "CPU";
      if (!stats) {
        lines.push({ text: "--", tone: "muted" });
      } else {
        const pct = Math.round(stats.cpu);
        const tone: Tone = pct >= 90 ? "bad" : pct >= 75 ? "warn" : "ok";
        lines.push({ text: `${pct}%`, tone, bold: true });
        lines.push({ text: renderBar(stats.cpu / 100, barW), tone });
        if (deck.statsHistory.cpu.length > 0) {
          lines.push({ text: renderSparkline(deck.statsHistory.cpu, sparkW, [0, 100]), tone: "accent" });
        }
        if (!focused && pct >= 90) borderTone = "bad";
      }
      break;
    }

    case "gpu": {
      title = stats?.gpu?.name ? truncateDisplay(`GPU ${stats.gpu.name}`, innerW + 2) : "GPU";
      if (!stats?.gpu) {
        lines.push({ text: stats ? "No GPU" : "--", tone: "muted" });
      } else {
        const g = stats.gpu;
        const pct = Math.round(g.util);
        const tone: Tone = pct >= 90 ? "bad" : pct >= 75 ? "warn" : "ok";
        lines.push({ text: `${pct}%${g.temp !== undefined ? ` · ${g.temp}°C` : ""}`, tone, bold: true });
        lines.push({ text: renderBar(g.util / 100, barW), tone });
        if (deck.statsHistory.gpu.length > 0) {
          lines.push({ text: renderSparkline(deck.statsHistory.gpu, sparkW, [0, 100]), tone: "accent" });
        }
        if (g.memUsed !== undefined && g.memTotal) {
          lines.push({ text: `${fmtBytes(g.memUsed)}/${fmtBytes(g.memTotal)}`, tone: "muted" });
        }
      }
      break;
    }

    case "memory": {
      title = "MEMORY";
      if (!stats) {
        lines.push({ text: "--", tone: "muted" });
      } else {
        const ratio = stats.memTotal > 0 ? stats.memUsed / stats.memTotal : 0;
        const pct = Math.round(ratio * 100);
        const tone: Tone = pct >= 90 ? "bad" : pct >= 80 ? "warn" : "accent";
        lines.push({ text: twoColLine(`${pct}%`, `${fmtBytes(stats.memUsed)}/${fmtBytes(stats.memTotal)}`, innerW), tone, bold: true });
        lines.push({ text: renderBar(ratio, barW), tone });
        if (deck.statsHistory.memPct.length > 0) {
          lines.push({ text: renderSparkline(deck.statsHistory.memPct, sparkW, [0, 100]), tone: "accent" });
        }
        if (stats.mem?.swapTotal) {
          lines.push({ text: `Swap ${fmtBytes(stats.mem.swapUsed ?? 0)}/${fmtBytes(stats.mem.swapTotal)}`, tone: "muted" });
        }
      }
      break;
    }

    case "uptime": {
      title = "UPTIME";
      if (!stats) {
        lines.push({ text: "--", tone: "muted" });
      } else {
        lines.push({ text: fmtUptime(stats.uptime), bold: true });
        if (stats.host) lines.push({ text: stats.host, tone: "muted" });
      }
      break;
    }

    case "load": {
      title = stats?.loadKind === "estimate" ? "BUSY" : "LOAD";
      if (!stats) {
        lines.push({ text: "--", tone: "muted" });
      } else {
        const [l1, l5, l15] = stats.load;
        const ratio = l1 / Math.max(1, stats.ncpu);
        const tone: Tone = ratio >= 1 ? "bad" : ratio >= 0.7 ? "warn" : "ok";
        lines.push({ text: `${l1.toFixed(2)} ${l5.toFixed(2)} ${l15.toFixed(2)}`, tone, bold: true });
        lines.push({ text: renderBar(ratio, barW), tone });
        if (deck.statsHistory.load.length > 0) {
          lines.push({ text: renderSparkline(deck.statsHistory.load, sparkW), tone: "accent" });
        }
      }
      break;
    }

    case "network": {
      title = "NETWORK";
      if (!stats) {
        lines.push({ text: "--", tone: "muted" });
      } else {
        const rxHist = deck.statsHistory.rx;
        const txHist = deck.statsHistory.tx;
        const combined = `↓${fmtRate(stats.net.rx)} ↑${fmtRate(stats.net.tx)}`;
        if (displayWidth(combined) <= innerW) {
          lines.push({ text: combined, bold: true });
        } else {
          lines.push({ text: `↓${fmtRate(stats.net.rx)}`, bold: true, tone: "accent" });
          lines.push({ text: `↑${fmtRate(stats.net.tx)}`, bold: true, tone: "ok" });
        }
        const peak = Math.max(1, ...rxHist, ...txHist);
        lines.push({
          text: `${renderBar(stats.net.rx / peak, Math.max(3, Math.min(8, Math.floor(innerW / 2))))} ${renderSparkline(rxHist, Math.max(4, innerW - 9))}`,
          tone: "accent",
        });
        if (txHist.length > 0) {
          lines.push({
            text: `↑ ${renderSparkline(txHist, Math.max(4, sparkW - 2))}`,
            tone: "ok",
          });
        }
      }
      break;
    }

    case "nowplaying": {
      const m = deck.media ?? deck.lastMedia;
      title = m ? `MEDIA · ${m.app}` : "NOW PLAYING";
      if (!m) {
        lines.push({ text: "Nothing playing", tone: "muted", center: true });
      } else {
        const icon = m.playing ? "▶" : "❚❚";
        const tag = deck.media ? "" : " [Last]";
        lines.push({ text: `${icon} ${m.title || "Untitled"}${tag}`, bold: true, tone: m.playing ? "ok" : "muted" });
        if (m.artist) lines.push({ text: m.artist, tone: "muted" });
        const ratio = m.duration > 0 ? m.position / m.duration : 0;
        const durText = `${fmtDuration(m.position)}/${fmtDuration(m.duration)}`;
        const mediaBarW = Math.max(4, innerW - durText.length - 1);
        lines.push({
          text: `${durText} ${renderBar(ratio, mediaBarW)}`,
          tone: "accent",
        });
        if (!focused && m.playing) borderTone = "ok";
      }
      break;
    }

    case "quota": {
      const res = renderQuotaLines(deck.ai, item.provider, item.quota, innerW, innerH, now, lines);
      title = res.label;
      if (!focused && res.tone !== "default") borderTone = res.tone;
      break;
    }

    case "sessions": {
      const sessions = deck.ai?.sessions ?? [];
      title = `SESSIONS (${sessions.length})`;
      if (sessions.length === 0) {
        lines.push({ text: "No active sessions", tone: "muted" });
      } else {
        const sorted = sessions.slice().sort((a, b) => {
          const rank = (s: string) => (s === "waiting" ? 0 : s === "working" ? 1 : 2);
          return rank(a.state) - rank(b.state) || b.updatedAt - a.updatedAt;
        });
        for (const s of sorted) {
          const mark = s.state === "waiting" ? "!" : s.state === "working" ? "*" : "·";
          const tone: Tone = s.state === "waiting" ? "warn" : s.state === "working" ? "ok" : "muted";
          lines.push({ text: twoColLine(`${mark} ${s.project}`, s.tool, innerW), tone });
        }
        if (!focused && sorted.some((s) => s.state === "waiting")) borderTone = "warn";
      }
      break;
    }

    case "entity": {
      const eid = item.entity?.id ?? "";
      const ent = eid ? deck.hass?.entities[eid] : undefined;
      title = item.entity?.name ?? ent?.name ?? (eid || "ENTITY");
      if (eid.startsWith("camera.")) {
        lines.push({ text: "[camera image]", tone: "muted", center: true });
        if (ent) lines.push({ text: ent.state, tone: isEntityActive(ent) ? "ok" : "muted", center: true });
      } else if (!ent) {
        lines.push({ text: deck.hass?.connected === false ? "HA offline" : "--", tone: "muted", center: true });
      } else {
        const active = isEntityActive(ent);
        lines.push({ text: formatEntityValue(ent), tone: active ? "ok" : "muted", bold: active, center: true });
        if (!focused && active) borderTone = "ok";
      }
      break;
    }

    case "weather": {
      const wx = deck.weather[item.id];
      title = wx ? `WX · ${wx.location}` : "WEATHER";
      if (!wx) {
        lines.push({ text: "No weather data", tone: "muted" });
      } else {
        renderWeatherLines(wx, innerW, lines);
      }
      break;
    }

    case "value": {
      const key = item.push?.key ?? "";
      title = item.push?.label ?? (key || "VALUE");
      const pv = key ? deck.pushed[key] : undefined;
      if (!pv) {
        lines.push({ text: "--", tone: "muted", center: true });
      } else {
        const stale = typeof pv.ttl === "number" && pv.ttl > 0 && now - pv.at > pv.ttl * 1000;
        const unit = item.push?.unit ?? pv.unit ?? "";
        lines.push({ text: `${pv.value}${unit}${stale ? " [STALE]" : ""}`, tone: stale ? "warn" : "accent", bold: true });
        if (pv.sub) lines.push({ text: pv.sub, tone: "muted" });
        lines.push({ text: fmtRelTime(pv.at, now), tone: "muted" });
      }
      break;
    }

    case "notifications": {
      const active = deck.notes.filter((n) => !n.ttl || now - n.at < n.ttl * 1000);
      title = `NOTES (${active.length})`;
      if (active.length === 0) {
        lines.push({ text: "No notifications", tone: "muted" });
      } else {
        for (const n of active) {
          const mark = n.level === "alert" ? "!" : n.level === "warn" ? "▲" : "•";
          const tone: Tone = n.level === "alert" ? "bad" : n.level === "warn" ? "warn" : "default";
          lines.push({ text: `${mark} ${n.title}`, tone });
        }
        if (!focused && active.some((n) => n.level === "alert")) borderTone = "bad";
      }
      break;
    }

    case "plugin": {
      title = item.plugin?.widget ?? "PLUGIN";
      const slot = deck.plugins[item.id];
      const res = renderPluginSlotLines(slot, innerW, innerH, now, lines);
      if (res.badge) title = `${title} (${res.badge})`;
      if (!focused && res.tone !== "default") borderTone = res.tone;
      break;
    }

    case "onair": {
      const view = onAirView(deck.onair);
      title = "ON AIR";
      if (view.on) {
        const timer = view.since !== undefined ? ` ${elapsed(now - view.since)}` : "";
        lines.push({ text: `● ON AIR${timer}`, tone: "bad", bold: true, center: true });
        if (view.reasons.length > 0) {
          lines.push({ text: view.reasons.map((r) => r.text).join(", "), tone: "warn", center: true });
        }
        if (!focused) borderTone = "bad";
      } else {
        lines.push({ text: "○ Off air", tone: "muted", center: true });
      }
      break;
    }

    case "processes": {
      title = "PROCESSES";
      if (deck.processes.length > 0) {
        for (const proc of deck.processes) {
          const cpuStr = `${proc.cpu >= 10 ? Math.round(proc.cpu) : proc.cpu.toFixed(1)}%`;
          const tone: Tone = proc.cpu >= 80 ? "bad" : proc.cpu >= 40 ? "warn" : "ok";
          lines.push({ text: twoColLine(proc.name, cpuStr, innerW), tone });
        }
      } else if (!stats) {
        lines.push({ text: "Top CPU", tone: "muted" });
      } else {
        lines.push({ text: `Top CPU (${Math.round(stats.cpu)}%)`, bold: true });
      }
      break;
    }

    default: {
      const _exhaustive: never = item.widget;
      return _exhaustive;
    }
  }

  return {
    title,
    summary: lines.map((l) => l.text).join(" | "),
    lines,
    borderTone,
  };
}

function renderHeader(
  canvas: Canvas,
  deck: DeckState,
  pages: Page[],
  activePage: Page | null,
  readOnly: boolean,
  hitboxes: Hitbox[],
): number {
  canvas.fillRect(0, 0, canvas.cols, 1, " ", "default", BG_BAR);
  canvas.fillRect(0, 1, canvas.cols, 1, " ", "default", BG_CANVAS);

  let x = 0;
  x += canvas.write(x, 0, " NOOKDECK ", canvas.cols - x, { tone: "accent", bold: true, bg: BG_BAR });

  const statusText =
    deck.status === "online"
      ? "● ONLINE"
      : deck.status === "connecting"
        ? "○ CONNECTING"
        : deck.status === "pair"
          ? "◆ PAIR"
          : `× OFFLINE${deck.closeCode ? `(${deck.closeCode})` : ""}`;
  const statusTone: Tone =
    deck.status === "online"
      ? "ok"
      : deck.status === "connecting"
        ? "warn"
        : deck.status === "pair"
          ? "warn"
          : "bad";
  x += canvas.write(x, 0, statusText, canvas.cols - x, { tone: statusTone, bold: true, bg: BG_BAR });

  if (deck.localSession) {
    x += canvas.write(x, 0, " · LOCAL", canvas.cols - x, { tone: "muted", bg: BG_BAR });
  }
  if (readOnly) {
    x += canvas.write(x, 0, " [RO]", canvas.cols - x, { tone: "warn", bold: true, bg: BG_BAR });
  }
  if (deck.onair?.on) {
    x += canvas.write(x, 0, " [ON AIR]", canvas.cols - x, { tone: "bad", bold: true, bg: BG_BAR });
  }
  if (deck.perms.length > 0 || deck.questions.length > 0) {
    x += canvas.write(x, 0, ` [P:${deck.perms.length} Q:${deck.questions.length}]`, canvas.cols - x, { tone: "warn", bold: true, bg: BG_BAR });
  }
  if (deck.sleepAt !== null) {
    x += canvas.write(x, 0, " [SLEEP]", canvas.cols - x, { tone: "muted", bg: BG_BAR });
  }

  if (deck.stats && canvas.cols >= 50) {
    const memPct = deck.stats.memTotal > 0 ? Math.round((deck.stats.memUsed / deck.stats.memTotal) * 100) : 0;
    const chip = `CPU ${Math.round(deck.stats.cpu)}% · MEM ${memPct}% `;
    const chipW = displayWidth(chip);
    if (canvas.cols - chipW > x + 2) {
      canvas.write(canvas.cols - chipW, 0, chip, chipW, { tone: "muted", bg: BG_BAR });
    }
  }

  let tx = 1;
  for (let i = 0; i < pages.length; i++) {
    const p = pages[i]!;
    const isAct = p.id === activePage?.id;
    const label = isAct ? ` ${i + 1}:${p.name} ` : ` ${i + 1}:${p.name} `;
    const w = displayWidth(label);
    if (tx + w >= canvas.cols) break;
    const written = canvas.write(tx, 1, label, canvas.cols - tx, {
      tone: isAct ? "default" : "muted",
      bold: isAct,
      fg: isAct ? [255, 255, 255] : undefined,
      bg: isAct ? [37, 99, 235] : BG_BAR,
    });
    if (written > 0) {
      hitboxes.push({
        x1: tx + 1,
        y1: 2,
        x2: tx + written,
        y2: 2,
        target: { kind: "page", pageId: p.id },
      });
    }
    tx += written + 1;
  }

  if (deck.goto) {
    const targetPage = resolveActivePage(deck.layout, null, deck.goto.pageId);
    const gotoStr = `Goto→${targetPage?.name ?? deck.goto.pageId}(${deck.goto.countdown}s)`;
    const gw = displayWidth(gotoStr);
    if (tx + gw + 1 < canvas.cols) {
      const gx = canvas.cols - gw - 1;
      canvas.write(gx, 1, gotoStr, gw, { tone: "warn", bold: true });
      if (targetPage) {
        hitboxes.push({
          x1: gx + 1,
          y1: 2,
          x2: gx + gw,
          y2: 2,
          target: { kind: "page", pageId: targetPage.id },
        });
      }
    }
  } else if (deck.notice && tx + 6 < canvas.cols) {
    canvas.write(tx + 1, 1, deck.notice, canvas.cols - tx - 2, { tone: "warn" });
  }

  return 2;
}

function renderFooter(canvas: Canvas, ui: TuiUiState, readOnly: boolean, now: number): void {
  const y = canvas.rows - 1;
  canvas.fillRect(0, y, canvas.cols, 1, " ", "default", BG_BAR);
  const toastActive = ui.toast && now - ui.toast.at < 4000;
  if (toastActive && ui.toast) {
    const prefix = ui.toast.ok ? "✓ " : "! ";
    canvas.write(1, y, `${prefix}${ui.toast.text}`, canvas.cols - 2, {
      tone: ui.toast.ok ? "ok" : "bad",
      bold: true,
      bg: BG_BAR,
    });
    return;
  }
  const hints = readOnly
    ? "Arrows/hjkl:Nav 1-9/Tab:Page n:Notes ?:Help r:Reconn q:Quit [READ-ONLY]"
    : "Arrows/hjkl:Nav Enter:Act 1-9/Tab:Page n:Notes ?:Help r:Reconn q:Quit";
  canvas.write(1, y, hints, canvas.cols - 2, { tone: "muted", bg: BG_BAR });
}

function renderGridPage(
  canvas: Canvas,
  page: Page,
  deck: DeckState,
  ui: TuiUiState,
  topY: number,
  availH: number,
  hitboxes: Hitbox[],
  now: number,
): void {
  const cols = Math.max(1, page.columns);
  const rows = Math.max(1, page.rows);
  const padX = canvas.cols >= cols * 10 ? 1 : 0;
  const colGap = canvas.cols >= cols * 10 ? 1 : 0;
  const areaW = canvas.cols - padX * 2;
  const cellSpanW = areaW + colGap;

  const colStart = (c: number): number => padX + Math.floor((c * cellSpanW) / cols);
  const colEnd = (cEnd: number): number => padX + Math.floor((cEnd * cellSpanW) / cols) - colGap;

  const rowY: number[] = [];
  const spanH = Math.max(rows * 3, availH);
  for (let r = 0; r <= rows; r++) {
    rowY.push(topY + Math.floor((r * spanH) / rows));
  }

  const focused = findTileAt(page, ui.cursorX, ui.cursorY);
  const sorted = sortedPageItems(page);

  for (const item of sorted) {
    const b = itemBounds(item, page);
    const x1 = colStart(b.x);
    const x2 = colEnd(b.x + b.w);
    const y1 = rowY[b.y]!;
    const y2 = Math.min(canvas.rows - 1, rowY[b.y + b.h]!);
    const cardW = x2 - x1;
    const cardH = y2 - y1;
    if (cardW < 4 || cardH < 3) continue;

    const isFocused = focused ? focused.id === item.id : false;
    const padIn = cardW >= 10 ? 1 : 0;
    const innerW = Math.max(1, cardW - 2 - padIn * 2);
    const innerH = Math.max(1, cardH - 2);
    const view = buildTileRender(item, deck, innerW, innerH, now, isFocused);

    const itemRgb = parseHexColor(item.color);
    const baseBg = isFocused ? BG_CARD_FOCUSED : BG_CARD;
    const cardBg = itemRgb ? mixRgb(baseBg, itemRgb, isFocused ? 0.22 : 0.10) : baseBg;
    const borderRgb = isFocused
      ? TONE_RGB.cursor
      : view.borderTone !== "default"
        ? TONE_RGB[view.borderTone]
        : itemRgb
          ? mixRgb(itemRgb, [255, 255, 255], 0.15)
          : [56, 68, 84] as const;
    const titlePrefix = isFocused ? "◆ " : "";
    const titleRgb = isFocused ? TONE_RGB.cursor : itemRgb ? mixRgb(itemRgb, [255, 255, 255], 0.35) : TONE_RGB.accent;

    canvas.fillRect(x1, y1, cardW, cardH, " ", "default", cardBg);
    canvas.drawBox(x1, y1, cardW, cardH, isFocused ? "cursor" : view.borderTone, isFocused, {
      fg: borderRgb,
      bg: cardBg,
      title: `${titlePrefix}${view.title}`,
      titleFg: titleRgb,
      titleBold: isFocused || Boolean(itemRgb),
    });

    const visibleCount = Math.min(innerH, view.lines.length);
    const padTop = innerH > visibleCount ? Math.floor((innerH - visibleCount) / 2) : 0;
    for (let i = 0; i < visibleCount; i++) {
      const ln = view.lines[i]!;
      const lw = displayWidth(ln.text);
      const startX = ln.center && lw < innerW
        ? x1 + 1 + padIn + Math.floor((innerW - lw) / 2)
        : x1 + 1 + padIn;
      canvas.write(startX, y1 + 1 + padTop + i, ln.text, innerW, {
        tone: ln.tone ?? "default",
        bold: ln.bold ?? false,
        fg: ln.fg,
        bg: cardBg,
      });
    }

    hitboxes.push({
      x1: x1 + 1,
      y1: y1 + 1,
      x2,
      y2,
      target: { kind: "tile", x: b.x, y: b.y, itemId: item.id },
    });
  }

  if (!focused && ui.cursorX >= 0 && ui.cursorX < cols && ui.cursorY >= 0 && ui.cursorY < rows) {
    const ex1 = colStart(ui.cursorX);
    const ex2 = colEnd(ui.cursorX + 1);
    const ey1 = rowY[ui.cursorY]!;
    const ey2 = Math.min(canvas.rows - 1, rowY[ui.cursorY + 1]!);
    if (ex2 - ex1 >= 4 && ey2 - ey1 >= 3) {
      canvas.drawBox(ex1, ey1, ex2 - ex1, ey2 - ey1, "cursor", true, { bg: BG_CANVAS });
    }
  }
}

function renderListPage(
  canvas: Canvas,
  page: Page,
  deck: DeckState,
  ui: TuiUiState,
  topY: number,
  availH: number,
  hitboxes: Hitbox[],
  now: number,
): void {
  const items = sortedPageItems(page);
  if (items.length === 0) {
    canvas.write(2, topY + 1, "(Empty page)", canvas.cols - 4, { tone: "muted" });
    return;
  }

  const selectedIdx = clamp(ui.listIndex, 0, items.length - 1);
  const visibleCount = Math.max(1, availH);
  let start = 0;
  if (items.length > visibleCount) {
    start = clamp(selectedIdx - Math.floor(visibleCount / 2), 0, items.length - visibleCount);
  }

  for (let i = 0; i < visibleCount && start + i < items.length; i++) {
    const idx = start + i;
    const item = items[idx]!;
    const b = itemBounds(item, page);
    const isSel = idx === selectedIdx;
    const y = topY + i;
    if (y >= canvas.rows - 1) break;

    const view = buildTileRender(item, deck, Math.max(16, canvas.cols - 6), 1, now, isSel);
    const marker = isSel ? "> " : "  ";
    const rowText = view.summary ? `${marker}${view.title} — ${view.summary}` : `${marker}${view.title}`;
    canvas.write(1, y, rowText, canvas.cols - 2, {
      tone: isSel ? "cursor" : view.borderTone !== "default" ? view.borderTone : "default",
      bold: isSel,
    });

    hitboxes.push({
      x1: 1,
      y1: y + 1,
      x2: canvas.cols,
      y2: y + 1,
      target: { kind: "tile", x: b.x, y: b.y, itemId: item.id },
    });
  }
}

function renderEmptyState(canvas: Canvas, deck: DeckState, topY: number, availH: number): void {
  const cy = topY + Math.max(1, Math.floor(availH / 2) - 1);
  const lines: TextLine[] =
    deck.status === "pair"
      ? [
          { text: "Pairing Required", tone: "warn", bold: true },
          { text: deck.notice || "Run nookdeck pair or provide --pin to connect.", tone: "muted" },
        ]
      : deck.status === "offline"
        ? [
            { text: "Offline — Agent Disconnected", tone: "bad", bold: true },
            { text: deck.notice || "Press r to reconnect or q to quit.", tone: "muted" },
          ]
        : deck.status === "connecting"
          ? [
              { text: "Connecting to Nookdeck Agent…", tone: "warn", bold: true },
              { text: deck.notice, tone: "muted" },
            ]
          : [
              { text: "Waiting for layout…", tone: "muted" },
            ];

  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i]!;
    if (!ln.text) continue;
    const w = displayWidth(ln.text);
    const x = Math.max(1, Math.floor((canvas.cols - w) / 2));
    canvas.write(x, cy + i, ln.text, canvas.cols - 2, { tone: ln.tone, bold: ln.bold });
  }
}

interface ModalButton {
  label: string;
  key: string;
  tone?: Tone;
}

interface ModalSpec {
  title: string;
  lines: (TextLine & { hitboxKey?: string })[];
  buttons: ModalButton[];
}

function buildModalSpec(deck: DeckState, ui: TuiUiState, readOnly: boolean, now: number): ModalSpec | null {
  switch (ui.modal.kind) {
    case "none":
      return null;

    case "help":
      return {
        title: "Help & Keybindings",
        lines: [
          { text: "Arrows / hjkl   Move focus between tiles" },
          { text: "Enter / Space   Activate button or open widget modal" },
          { text: "1-9 / Tab / [ ] Switch pages" },
          { text: "n / ?           Toggle Notifications / Help" },
          { text: "r / q / Ctrl+C  Reconnect / Quit" },
          { text: "Permission: y/a Allow, n/d Deny, Esc Dismiss", tone: "muted" },
          { text: "Question:   1-9 Choose, o Custom text, Enter Submit", tone: "muted" },
          { text: "Media:      Space/p Play, n Next, b Prev, +/- Vol, m Mute", tone: "muted" },
          { text: "Entity:     t/Enter Toggle, +/- Step", tone: "muted" },
        ],
        buttons: [{ label: "[Esc Close]", key: "esc" }],
      };

    case "notifications": {
      const active = deck.notes.filter((n) => !n.ttl || now - n.at < n.ttl * 1000);
      const lines: (TextLine & { hitboxKey?: string })[] =
        active.length === 0
          ? [{ text: "No active notifications.", tone: "muted" }]
          : active.slice(0, 10).map((n) => {
              const mark = n.level === "alert" ? "!" : n.level === "warn" ? "▲" : "•";
              const tone: Tone = n.level === "alert" ? "bad" : n.level === "warn" ? "warn" : "default";
              return {
                text: `${mark} ${n.title}${n.body ? " — " + n.body : ""} (${fmtRelTime(n.at, now)})`,
                tone,
              };
            });
      return {
        title: `Notifications (${active.length})`,
        lines,
        buttons: [{ label: "[Esc Close]", key: "esc" }],
      };
    }

    case "permission": {
      const modal = ui.modal;
      const req = deck.perms.find((p) => p.id === modal.id);
      if (!req) return null;
      const risk = req.risk ?? "low";
      const riskTone: Tone = risk === "high" ? "bad" : risk === "medium" ? "warn" : "ok";
      const lines: TextLine[] = [
        { text: `${req.source} · ${req.project}`, tone: "accent", bold: true },
        { text: `Tool: ${req.tool}   Risk: ${risk.toUpperCase()}`, tone: riskTone, bold: true },
        { text: req.summary },
      ];
      if (req.detail) lines.push({ text: req.detail, tone: "muted" });
      if (req.riskReason) lines.push({ text: `Reason: ${req.riskReason}`, tone: "warn" });
      if (readOnly) lines.push({ text: "(Read-only mode: answering blocked)", tone: "warn" });
      return {
        title: "Permission Request",
        lines,
        buttons: [
          { label: "[y Allow]", key: "allow", tone: "ok" },
          { label: "[n Deny]", key: "deny", tone: "bad" },
          { label: "[Esc Dismiss]", key: "esc", tone: "muted" },
        ],
      };
    }

    case "question": {
      const modal = ui.modal;
      const req = deck.questions.find((q) => q.id === modal.id);
      if (!req) return null;
      const q = req.questions[modal.step] ?? req.questions[0];
      if (!q) return null;
      const isMulti = q.multiSelect === true;
      const stepTag = req.questions.length > 1 ? ` (${modal.step + 1}/${req.questions.length})` : "";
      const lines: (TextLine & { hitboxKey?: string })[] = [
        { text: `${req.project}${q.header ? " · " + q.header : ""}${stepTag}${isMulti ? " (multi)" : ""}`, tone: "accent", bold: true },
        { text: q.question, bold: true },
      ];
      q.options.slice(0, 9).forEach((opt, idx) => {
        const checked = modal.selected.includes(idx);
        const prefix = isMulti ? (checked ? `[x] ${idx + 1}. ` : `[ ] ${idx + 1}. `) : `${idx + 1}. `;
        lines.push({
          text: `${prefix}${opt.label}${opt.description ? " — " + opt.description : ""}`,
          tone: checked ? "accent" : "default",
          hitboxKey: `opt:${idx}`,
        });
      });
      if (modal.customMode) {
        lines.push({ text: `Other: > ${modal.customText}_`, tone: "accent", bold: true });
      }
      if (readOnly) lines.push({ text: "(Read-only mode: submitting blocked)", tone: "warn" });

      const buttons: ModalButton[] = [];
      if (isMulti || modal.customMode) {
        buttons.push({ label: "[Enter Submit]", key: "submit", tone: "ok" });
      }
      if (!modal.customMode) {
        buttons.push({ label: "[o Other]", key: "other", tone: "accent" });
      }
      buttons.push({ label: "[Esc Dismiss]", key: "esc", tone: "muted" });
      return { title: "Claude Question", lines, buttons };
    }

    case "media": {
      const m = deck.media ?? deck.lastMedia;
      const vol = deck.stats?.volume;
      const lines: TextLine[] = [];
      if (!m) {
        lines.push({ text: "Nothing playing", tone: "muted" });
      } else {
        lines.push({ text: `${m.playing ? "▶" : "❚❚"} ${m.title || "Untitled"}`, bold: true, tone: m.playing ? "ok" : "default" });
        lines.push({ text: `${m.artist || "Unknown artist"}${m.album ? " — " + m.album : ""}`, tone: "muted" });
        const ratio = m.duration > 0 ? m.position / m.duration : 0;
        lines.push({ text: `${fmtDuration(m.position)}/${fmtDuration(m.duration)} ${renderBar(ratio, 18)}`, tone: "accent" });
      }
      if (vol) {
        lines.push({
          text: `Volume: ${vol.level}% ${renderBar(vol.level / 100, 12)}${vol.muted ? " [MUTED]" : ""}`,
          tone: vol.muted ? "warn" : "default",
        });
      } else {
        lines.push({ text: "Volume: --", tone: "muted" });
      }
      if (readOnly) lines.push({ text: "(Read-only mode: controls blocked)", tone: "warn" });
      return {
        title: "Media & Volume",
        lines,
        buttons: [
          { label: "[b Prev]", key: "previous" },
          { label: "[Space Play/Pause]", key: "playpause", tone: "accent" },
          { label: "[n Next]", key: "next" },
          { label: "[- Vol]", key: "vol-down" },
          { label: "[+ Vol]", key: "vol-up" },
          { label: "[m Mute]", key: "mute" },
          { label: "[Esc Close]", key: "esc", tone: "muted" },
        ],
      };
    }

    case "entity": {
      const modal = ui.modal;
      const page = deck.layout?.pages.find((p) => p.id === modal.pageId);
      const item = page?.items.find((it) => it.id === modal.itemId);
      const eid = item?.kind === "widget" ? item.entity?.id ?? "" : "";
      const ent = eid ? deck.hass?.entities[eid] : undefined;
      const name = (item?.kind === "widget" ? item.entity?.name : undefined) ?? ent?.name ?? (eid || modal.itemId);
      const lines: TextLine[] = [
        { text: `${name} (${eid})`, tone: "accent", bold: true },
      ];
      if (eid.startsWith("camera.")) {
        lines.push({ text: "[camera image]", tone: "muted" });
      }
      if (!ent) {
        lines.push({ text: "No entity state available", tone: "muted" });
      } else {
        lines.push({ text: `State: ${formatEntityValue(ent)}`, bold: true });
      }
      if (readOnly) lines.push({ text: "(Read-only mode: controls blocked)", tone: "warn" });
      return {
        title: "Entity Control",
        lines,
        buttons: [
          { label: "[t Toggle]", key: "toggle", tone: "ok" },
          { label: "[- Step]", key: "step-down" },
          { label: "[+ Step]", key: "step-up" },
          { label: "[Esc Close]", key: "esc", tone: "muted" },
        ],
      };
    }

    case "plugin": {
      const modal = ui.modal;
      const slot = deck.plugins[modal.itemId];
      const buttons = slot && "render" in slot && slot.render === "card" ? extractCardButtons(slot.data.root) : [];
      const selected = clamp(modal.selectedAction, 0, Math.max(0, buttons.length - 1));
      const lines: (TextLine & { hitboxKey?: string })[] =
        buttons.length === 0
          ? [{ text: "No card actions available.", tone: "muted" }]
          : buttons.map((btn, idx) => ({
              text: `${idx === selected ? "▶ " : "  "}${btn.label || btn.icon || btn.action}${btn.active ? " [ON]" : ""}`,
              tone: idx === selected ? "cursor" : btn.active ? "ok" : "default",
              bold: idx === selected,
              hitboxKey: `action:${idx}`,
            }));
      if (readOnly) lines.push({ text: "(Read-only mode: actions blocked)", tone: "warn" });
      return {
        title: "Plugin Actions",
        lines,
        buttons: [
          { label: "[Enter Run]", key: "run", tone: "accent" },
          { label: "[Esc Close]", key: "esc", tone: "muted" },
        ],
      };
    }

    default: {
      const _exhaustive: never = ui.modal;
      return _exhaustive;
    }
  }
}

function renderModal(canvas: Canvas, spec: ModalSpec, hitboxes: Hitbox[]): void {
  const maxInnerW = Math.max(18, canvas.cols - 6);
  const longestLine = Math.max(
    displayWidth(spec.title) + 4,
    ...spec.lines.map((l) => displayWidth(l.text)),
    Math.min(maxInnerW, spec.buttons.map((b) => b.label).join(" ").length),
  );
  const innerW = Math.min(maxInnerW, Math.max(24, longestLine + 2));
  const mw = Math.min(canvas.cols - 2, innerW + 4);
  const btnAreaW = Math.max(10, mw - 4);

  const buttonRows: ModalButton[][] = [];
  let curRow: ModalButton[] = [];
  let curW = 0;
  for (const btn of spec.buttons) {
    const bw = displayWidth(btn.label);
    const need = curRow.length === 0 ? bw : bw + 1;
    if (curRow.length > 0 && curW + need > btnAreaW) {
      buttonRows.push(curRow);
      curRow = [btn];
      curW = bw;
    } else {
      curRow.push(btn);
      curW += need;
    }
  }
  if (curRow.length > 0) buttonRows.push(curRow);

  const btnRowCount = Math.max(1, buttonRows.length);
  const maxBodyRows = Math.max(1, canvas.rows - (4 + btnRowCount));
  const visibleLines = spec.lines.slice(0, maxBodyRows);
  const mh = Math.min(canvas.rows, visibleLines.length + 4 + btnRowCount);

  const x0 = Math.max(0, Math.floor((canvas.cols - mw) / 2));
  const y0 = Math.max(0, Math.floor((canvas.rows - mh) / 2));

  canvas.fillRect(x0, y0, mw, mh, " ", "default", BG_MODAL);
  canvas.drawBox(x0, y0, mw, mh, "accent", true, { bg: BG_MODAL, title: spec.title });

  const bodyEndY = y0 + mh - 1 - btnRowCount;
  for (let i = 0; i < visibleLines.length; i++) {
    const ln = visibleLines[i]!;
    const ly = y0 + 2 + i;
    if (ly >= bodyEndY) break;
    const written = canvas.write(x0 + 2, ly, ln.text, mw - 4, {
      tone: ln.tone ?? "default",
      bold: ln.bold ?? false,
    });
    if (ln.hitboxKey && written > 0) {
      hitboxes.push({
        x1: x0 + 3,
        y1: ly + 1,
        x2: x0 + 2 + written,
        y2: ly + 1,
        target: { kind: "modal-action", key: ln.hitboxKey },
      });
    }
  }

  for (let r = 0; r < buttonRows.length; r++) {
    const btnY = y0 + mh - 1 - buttonRows.length + r;
    let bx = x0 + 2;
    for (const btn of buttonRows[r]!) {
      const written = canvas.write(bx, btnY, btn.label, x0 + mw - 1 - bx, {
        tone: btn.tone ?? "default",
        bold: true,
      });
      if (written > 0) {
        hitboxes.push({
          x1: bx + 1,
          y1: btnY + 1,
          x2: bx + written,
          y2: btnY + 1,
          target: { kind: "modal-action", key: btn.key },
        });
      }
      bx += written + 1;
    }
  }
}

export function renderTui(
  deck: DeckState,
  ui: TuiUiState,
  opts: { cols: number; rows: number; color: boolean; readOnly: boolean; now?: number },
): RenderOutput {
  const cols = Math.max(20, Math.floor(opts.cols));
  const rows = Math.max(6, Math.floor(opts.rows));
  const now = opts.now ?? Date.now();
  const canvas = new Canvas(cols, rows);
  const hitboxes: Hitbox[] = [];

  const pages = deck.layout?.pages ?? [];
  const activePage = resolveActivePage(deck.layout, ui.activePageId);
  const grid = isGridMode(activePage, cols);
  const mode: "grid" | "list" = grid ? "grid" : "list";

  const topY = renderHeader(canvas, deck, pages, activePage, opts.readOnly, hitboxes);
  const availH = Math.max(1, rows - topY - 1);

  if (!activePage || deck.status === "pair") {
    renderEmptyState(canvas, deck, topY, availH);
  } else if (grid) {
    renderGridPage(canvas, activePage, deck, ui, topY, availH, hitboxes, now);
  } else {
    renderListPage(canvas, activePage, deck, ui, topY, availH, hitboxes, now);
  }

  renderFooter(canvas, ui, opts.readOnly, now);

  const modalSpec = buildModalSpec(deck, ui, opts.readOnly, now);
  if (modalSpec) {
    renderModal(canvas, modalSpec, hitboxes);
  }

  return {
    frame: canvas.render(opts.color),
    hitboxes,
    mode,
  };
}

export function renderSnapshot(
  deck: DeckState,
  ui: TuiUiState,
  opts: { cols: number; color: boolean; readOnly: boolean; now?: number },
): string {
  const page = resolveActivePage(deck.layout, ui.activePageId);
  const grid = isGridMode(page, opts.cols);
  let rows = 24;
  if (page && deck.status !== "pair") {
    if (grid) {
      rows = Math.max(18, 3 + page.rows * 5 + 1);
    } else {
      rows = Math.max(12, 3 + Math.max(1, page.items.length) + 1);
    }
  }
  return renderTui(deck, ui, { ...opts, rows }).frame;
}
