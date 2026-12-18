import type { AiSnapshot, ProviderQuota } from "../ai/types";
import type { Action, Item, Layout, Page, WidgetKind } from "../config";
import type { PhoneEntity } from "../hass/entities";
import type { Media } from "../media";
import type { PermissionRequest } from "../permissions";
import type { CardData } from "../plugins/card";
import type { ProcessInfo } from "../processes";
import type { QuestionRequest } from "../questions";
import type { Stats } from "../stats";
import type { WeatherData } from "../weather";
import type { OnAirMsg } from "../../web/shared/onair";

export type { Action, AiSnapshot, Item, Layout, Media, OnAirMsg, Page, PermissionRequest, PhoneEntity, ProcessInfo, ProviderQuota, QuestionRequest, Stats, WeatherData, WidgetKind };

export type TuiTarget =
  | { kind: "local"; baseUrl: string; wsUrl: string; hostKey: string }
  | { kind: "remote"; baseUrl: string; wsUrl: string; hostKey: string };

export interface TuiCliOptions {
  target: TuiTarget;
  page?: string;
  readOnly: boolean;
  once: boolean;
  pin?: string;
  name: string;
  color: boolean;
}

export interface PushedValue {
  value: string | number;
  sub?: string;
  unit?: string;
  ttl?: number;
  at: number;
}

export interface DeckNotice {
  id: string;
  title: string;
  body?: string;
  level?: "info" | "warn" | "alert";
  at: number;
  ttl?: number;
}

export interface GotoReq {
  id: string;
  pageId: string;
  countdown: number;
  reason?: string;
  at: number;
}

export interface HassState {
  entities: Record<string, PhoneEntity>;
  connected: boolean;
}

export type TuiPluginSlot =
  | { render: "stat"; data: { value: string | number; unit?: string; label?: string; delta?: number; points?: number[] } }
  | { render: "gauge"; data: { value: number; label?: string } }
  | { render: "text"; data: { title?: string; body: string } }
  | { render: "list"; data: { items: { title: string; subtitle?: string; value?: string }[] } }
  | { render: "chart"; data: { points: number[]; label?: string; unit?: string } }
  | { render: "image"; data: { url: string; fit?: string } }
  | { render: "status"; data: { state: "ok" | "warn" | "error" | "off"; label: string; title?: string; value?: string; unit?: string; detail?: string; points?: number[] } }
  | { render: "card"; data: CardData }
  | { custom: "weather"; data: WeatherData }
  | { custom: "quota"; data: ProviderQuota }
  | { custom: "error"; data: { error: string } }
  | { custom: string; data: Record<string, unknown> }
  | null;

export type ConnectionStatus = "connecting" | "online" | "offline" | "pair";

export interface DeckState {
  status: ConnectionStatus;
  layout: Layout | null;
  stats: Stats | null;
  statsHistory: {
    cpu: number[];
    gpu: number[];
    memPct: number[];
    rx: number[];
    tx: number[];
    load: number[];
  };
  media: Media | null;
  lastMedia: Media | null;
  ai: AiSnapshot | null;
  perms: PermissionRequest[];
  questions: QuestionRequest[];
  hass: HassState | null;
  weather: Record<string, WeatherData>;
  pushed: Record<string, PushedValue>;
  plugins: Record<string, TuiPluginSlot>;
  notes: DeckNotice[];
  processes: ProcessInfo[];
  goto: GotoReq | null;
  modeOverride: "dark" | "light" | null;
  sounds: string[];
  sleepAt: number | null;
  onair: OnAirMsg | null;
  notice: string;
  closeCode: number | null;
  deviceId: string | null;
  localSession: boolean;
}

export type TuiModal =
  | { kind: "none" }
  | { kind: "help" }
  | { kind: "permission"; id: string }
  | {
      kind: "question";
      id: string;
      step: number;
      selected: number[];
      answers: Record<string, string>;
      other: string[];
      customMode: boolean;
      customText: string;
    }
  | { kind: "media" }
  | { kind: "entity"; pageId: string; itemId: string }
  | { kind: "plugin"; pageId: string; itemId: string; selectedAction: number }
  | { kind: "notifications" };

export interface TuiToast {
  text: string;
  ok: boolean;
  at: number;
}

export interface TuiUiState {
  activePageId: string | null;
  cursorX: number;
  cursorY: number;
  listIndex: number;
  modal: TuiModal;
  toast: TuiToast | null;
  dismissedPromptIds: string[];
  appliedGotoId?: string | null;
}

export type HitboxTarget =
  | { kind: "page"; pageId: string }
  | { kind: "tile"; x: number; y: number; itemId: string }
  | { kind: "modal-action"; key: string };

export interface Hitbox {
  /** 1-based inclusive terminal coordinates matching SGR mouse reporting. */
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  target: HitboxTarget;
}

export interface RenderOutput {
  frame: string;
  hitboxes: Hitbox[];
  mode: "grid" | "list";
}

export type TuiInputEvent =
  | { kind: "nav"; dx: number; dy: number }
  | { kind: "activate" }
  | { kind: "key"; key: string }
  | { kind: "backspace" }
  | { kind: "esc" }
  | { kind: "mouse-click"; x: number; y: number }
  | { kind: "quit" };

export type TuiCommand =
  | { kind: "quit" }
  | { kind: "reconnect" }
  | { kind: "press"; pageId: string; itemId: string }
  | { kind: "permission-answer"; id: string; decision: "allow" | "deny" }
  | { kind: "question-answer"; id: string; answers?: Record<string, string>; other?: string[]; release?: boolean }
  | { kind: "media"; command: "playpause" | "next" | "previous" | "resume" }
  | { kind: "volume"; level?: number; muted?: boolean }
  | { kind: "hass-control"; pageId: string; itemId: string; op: string; value?: unknown }
  | { kind: "plugin-card-action"; tile: string; action: string; args?: Record<string, unknown> };
