import { parseOnAir } from "../../web/shared/onair";
import { validateCard, type CardArgs, type CardNode } from "../plugins/card";
import type {
  AiSnapshot,
  ConnectionStatus,
  DeckNotice,
  DeckState,
  HassState,
  Hitbox,
  Item,
  Layout,
  Media,
  Page,
  PermissionRequest,
  PhoneEntity,
  ProcessInfo,
  ProviderQuota,
  PushedValue,
  QuestionRequest,
  Stats,
  TuiCommand,
  TuiInputEvent,
  TuiModal,
  TuiPluginSlot,
  TuiUiState,
  WeatherData,
} from "./types";

const MAX_STATS_HISTORY = 30;
const MAX_NOTES = 50;

export type CardButtonNode = Extract<CardNode, { t: "button" }>;

export const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

const isFiniteNum = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);

export const clamp = (n: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, n));

export function parseResultMessage(msg: unknown): { ok: boolean; error?: string } | null {
  if (!isObj(msg) || msg.type !== "result") return null;
  return {
    ok: Boolean(msg.ok),
    ...(typeof msg.error === "string" && msg.error ? { error: msg.error } : {}),
  };
}

const asMs = (v: unknown, fallback: number): number => {
  if (isFiniteNum(v)) return v >= 1e9 && v < 1e12 ? v * 1000 : v;
  if (typeof v === "string") {
    const parsed = Date.parse(v);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
};

const pushHistory = (arr: number[], value: number): number[] => {
  const next = arr.length >= MAX_STATS_HISTORY ? arr.slice(arr.length - MAX_STATS_HISTORY + 1) : arr.slice();
  next.push(value);
  return next;
};

const soundKey = (id: string): string => id.replace(/^snd:/, "");

export function createDeckState(): DeckState {
  return {
    status: "connecting",
    layout: null,
    stats: null,
    statsHistory: { cpu: [], gpu: [], memPct: [], rx: [], tx: [], load: [] },
    media: null,
    lastMedia: null,
    ai: null,
    perms: [],
    questions: [],
    hass: null,
    weather: {},
    pushed: {},
    plugins: {},
    notes: [],
    processes: [],
    goto: null,
    modeOverride: null,
    sounds: [],
    sleepAt: null,
    onair: null,
    notice: "",
    closeCode: null,
    deviceId: null,
    localSession: false,
  };
}

export function createUiState(): TuiUiState {
  return {
    activePageId: null,
    cursorX: 0,
    cursorY: 0,
    listIndex: 0,
    modal: { kind: "none" },
    toast: null,
    dismissedPromptIds: [],
    appliedGotoId: null,
  };
}

function isPageLike(v: unknown): v is Page {
  return (
    isObj(v) &&
    typeof v.id === "string" &&
    typeof v.name === "string" &&
    isFiniteNum(v.columns) &&
    isFiniteNum(v.rows) &&
    Array.isArray(v.items)
  );
}

function isLayoutLike(v: unknown): v is Layout {
  return isObj(v) && Array.isArray(v.pages) && v.pages.every(isPageLike);
}

function parseStats(v: unknown): Stats | null {
  if (!isObj(v)) return null;
  if (!isFiniteNum(v.cpu) || !isFiniteNum(v.memUsed) || !isFiniteNum(v.memTotal)) return null;
  const loadArr = Array.isArray(v.load) ? v.load : [0, 0, 0];
  const load: [number, number, number] = [
    isFiniteNum(loadArr[0]) ? loadArr[0] : 0,
    isFiniteNum(loadArr[1]) ? loadArr[1] : 0,
    isFiniteNum(loadArr[2]) ? loadArr[2] : 0,
  ];
  const netObj = isObj(v.net) ? v.net : {};
  const rx = isFiniteNum(netObj.rx) ? netObj.rx : 0;
  const tx = isFiniteNum(netObj.tx) ? netObj.tx : 0;
  const volObj = isObj(v.volume) && isFiniteNum(v.volume.level) && typeof v.volume.muted === "boolean"
    ? { level: clamp(Math.round(v.volume.level), 0, 100), muted: v.volume.muted }
    : null;
  let gpu: Stats["gpu"];
  if (isObj(v.gpu) && isFiniteNum(v.gpu.util)) {
    gpu = {
      util: clamp(v.gpu.util, 0, 100),
      ...(isFiniteNum(v.gpu.memUsed) ? { memUsed: v.gpu.memUsed } : {}),
      ...(isFiniteNum(v.gpu.memTotal) ? { memTotal: v.gpu.memTotal } : {}),
      ...(isFiniteNum(v.gpu.temp) ? { temp: v.gpu.temp } : {}),
      ...(typeof v.gpu.name === "string" ? { name: v.gpu.name } : {}),
    };
  }
  const cores = Array.isArray(v.cores) ? v.cores.filter(isFiniteNum) : undefined;
  let mem: Stats["mem"];
  if (isObj(v.mem)) {
    mem = {
      ...(isFiniteNum(v.mem.cached) ? { cached: v.mem.cached } : {}),
      ...(isFiniteNum(v.mem.swapUsed) ? { swapUsed: v.mem.swapUsed } : {}),
      ...(isFiniteNum(v.mem.swapTotal) ? { swapTotal: v.mem.swapTotal } : {}),
    };
  }
  return {
    cpu: clamp(v.cpu, 0, 100),
    memUsed: Math.max(0, v.memUsed),
    memTotal: Math.max(0, v.memTotal),
    uptime: isFiniteNum(v.uptime) ? Math.max(0, v.uptime) : 0,
    load,
    loadKind: v.loadKind === "estimate" ? "estimate" : "loadavg",
    time: isFiniteNum(v.time) ? v.time : 0,
    host: typeof v.host === "string" ? v.host : "",
    net: { rx: Math.max(0, rx), tx: Math.max(0, tx) },
    volume: volObj,
    ...(gpu ? { gpu } : {}),
    ncpu: isFiniteNum(v.ncpu) && v.ncpu > 0 ? v.ncpu : 1,
    ...(cores ? { cores } : {}),
    ...(mem ? { mem } : {}),
  };
}

function parseMedia(v: unknown): Media | null {
  if (!isObj(v)) return null;
  const title = typeof v.title === "string" ? v.title : "";
  const artist = typeof v.artist === "string" ? v.artist : "";
  if (!title && !artist) return null;
  return {
    app: typeof v.app === "string" ? v.app : "Player",
    title,
    artist,
    album: typeof v.album === "string" ? v.album : "",
    playing: Boolean(v.playing),
    position: isFiniteNum(v.position) ? Math.max(0, v.position) : 0,
    duration: isFiniteNum(v.duration) ? Math.max(0, v.duration) : 0,
    ...(typeof v.artwork === "string" ? { artwork: v.artwork } : {}),
  };
}

function isAiSnapshotLike(v: unknown): v is AiSnapshot {
  return isObj(v) && Array.isArray(v.providers) && Array.isArray(v.sessions);
}

function isPermissionLike(v: unknown): v is PermissionRequest {
  return (
    isObj(v) &&
    typeof v.id === "string" &&
    v.id.length > 0 &&
    typeof v.tool === "string" &&
    typeof v.summary === "string"
  );
}

function isQuestionLike(v: unknown): v is QuestionRequest {
  return (
    isObj(v) &&
    typeof v.id === "string" &&
    v.id.length > 0 &&
    Array.isArray(v.questions) &&
    v.questions.length > 0
  );
}

function isPhoneEntityLike(v: unknown): v is PhoneEntity {
  return isObj(v) && typeof v.state === "string" && typeof v.name === "string" && typeof v.domain === "string";
}

function asWeatherData(v: Record<string, unknown>): WeatherData | null {
  const nowObj = v.now;
  if (!isObj(nowObj) || !isFiniteNum(nowObj.temp)) return null;
  const tempUnit = v.tempUnit === "f" ? "f" : "c";
  const units = v.units === "imperial" ? "imperial" : "metric";
  const source = v.source === "hass" ? "hass" : "open-meteo";
  return {
    now: {
      temp: nowObj.temp,
      condition: typeof nowObj.condition === "string" ? nowObj.condition : "",
      code: typeof nowObj.code === "number" ? nowObj.code : 0,
      icon: typeof nowObj.icon === "string" ? nowObj.icon : "cloud",
      ...(typeof nowObj.feels === "number" ? { feels: nowObj.feels } : {}),
      ...(typeof nowObj.humidity === "number" ? { humidity: nowObj.humidity } : {}),
      ...(typeof nowObj.wind === "number" ? { wind: nowObj.wind } : {}),
      ...(typeof nowObj.windUnit === "string" ? { windUnit: nowObj.windUnit } : {}),
      ...(typeof nowObj.aqi === "number" ? { aqi: nowObj.aqi } : {}),
    },
    hourly: [],
    daily: Array.isArray(v.daily)
      ? v.daily
          .filter(isObj)
          .map((d) => ({
            date: typeof d.date === "string" ? d.date : "",
            min: typeof d.min === "number" ? d.min : 0,
            max: typeof d.max === "number" ? d.max : 0,
            condition: typeof d.condition === "string" ? d.condition : "",
            code: typeof d.code === "number" ? d.code : 0,
            icon: typeof d.icon === "string" ? d.icon : "cloud",
            ...(typeof d.pop === "number" ? { pop: d.pop } : {}),
          }))
      : [],
    source,
    location: typeof v.location === "string" ? v.location : "",
    units,
    tempUnit,
    updatedAt: typeof v.updatedAt === "number" ? v.updatedAt : 0,
  };
}

function asProviderQuota(v: Record<string, unknown>): ProviderQuota | null {
  if (typeof v.id !== "string" || !Array.isArray(v.windows)) return null;
  const id =
    v.id === "claude" || v.id === "codex" || v.id === "antigravity" || v.id === "opencode" || v.id === "grok"
      ? v.id
      : null;
  if (!id) return null;
  const windows = v.windows
    .filter((w): w is Record<string, unknown> => isObj(w) && typeof w.id === "string")
    .map((w) => ({
      id: String(w.id),
      label: typeof w.label === "string" ? w.label : String(w.id),
      usedPercent: typeof w.usedPercent === "number" ? w.usedPercent : null,
      ...(typeof w.resetsAt === "number" ? { resetsAt: w.resetsAt } : {}),
      ...(typeof w.windowMinutes === "number" ? { windowMinutes: w.windowMinutes } : {}),
    }));
  return {
    id,
    name: typeof v.name === "string" ? v.name : id,
    ...(typeof v.plan === "string" ? { plan: v.plan } : {}),
    windows,
    ...(typeof v.error === "string" ? { error: v.error } : {}),
    updatedAt: typeof v.updatedAt === "number" ? v.updatedAt : 0,
    ...(v.status === "needs_login" ? { status: "needs_login" as const } : {}),
  };
}

function parseCustomPluginSlot(kind: string, rawData: unknown): TuiPluginSlot {
  const data = isObj(rawData) ? rawData : {};
  if (kind === "weather") {
    const wx = asWeatherData(data);
    if (wx) return { custom: "weather", data: wx };
  }
  if (kind === "quota") {
    const pq = asProviderQuota(data);
    if (pq) return { custom: "quota", data: pq };
  }
  if (kind === "error") {
    return { custom: "error", data: { error: typeof data.error === "string" ? data.error.slice(0, 200) : "Error" } };
  }
  return { custom: kind, data };
}

function parsePluginSlot(v: unknown): TuiPluginSlot {
  if (v === null) return null;
  if (!isObj(v)) return null;
  if (typeof v.error === "string") {
    return { custom: "error", data: { error: v.error.slice(0, 200) } };
  }
  const render = v.render;
  if (typeof render === "string" && render.startsWith("custom:")) {
    return parseCustomPluginSlot(render.slice(7, 40), v.data);
  }
  if (typeof v.custom === "string") {
    return parseCustomPluginSlot(v.custom.slice(0, 40), v.data);
  }
  if (typeof render !== "string" || !isObj(v.data)) return null;
  const d = v.data;

  switch (render) {
    case "card": {
      const res = validateCard(d);
      return "data" in res ? { render: "card", data: res.data } : { custom: "error", data: { error: res.error } };
    }
    case "stat": {
      const val = d.value;
      if (typeof val !== "string" && !isFiniteNum(val)) return null;
      const points = Array.isArray(d.points) ? d.points.filter(isFiniteNum).slice(-60) : undefined;
      return {
        render: "stat",
        data: {
          value: val,
          ...(typeof d.unit === "string" ? { unit: d.unit } : {}),
          ...(typeof d.label === "string" ? { label: d.label } : {}),
          ...(isFiniteNum(d.delta) ? { delta: d.delta } : {}),
          ...(points && points.length > 0 ? { points } : {}),
        },
      };
    }
    case "gauge": {
      if (!isFiniteNum(d.value) || d.value < 0 || d.value > 100) return null;
      return {
        render: "gauge",
        data: {
          value: d.value,
          ...(typeof d.label === "string" ? { label: d.label } : {}),
        },
      };
    }
    case "text": {
      if (typeof d.body !== "string") return null;
      return {
        render: "text",
        data: {
          ...(typeof d.title === "string" ? { title: d.title } : {}),
          body: d.body,
        },
      };
    }
    case "list": {
      if (!Array.isArray(d.items)) return null;
      const items: { title: string; subtitle?: string; value?: string }[] = [];
      for (const row of d.items.slice(0, 20)) {
        if (!isObj(row) || typeof row.title !== "string") return null;
        const val = typeof row.value === "string" ? row.value : isFiniteNum(row.value) ? String(row.value) : undefined;
        items.push({
          title: row.title,
          ...(typeof row.subtitle === "string" ? { subtitle: row.subtitle } : {}),
          ...(val !== undefined ? { value: val } : {}),
        });
      }
      return { render: "list", data: { items } };
    }
    case "chart": {
      if (!Array.isArray(d.points)) return null;
      const points = d.points.filter(isFiniteNum).slice(-120);
      return {
        render: "chart",
        data: {
          points,
          ...(typeof d.label === "string" ? { label: d.label } : {}),
          ...(typeof d.unit === "string" ? { unit: d.unit } : {}),
        },
      };
    }
    case "image": {
      if (typeof d.url !== "string" || !d.url) return null;
      return {
        render: "image",
        data: {
          url: d.url,
          ...(d.fit === "cover" || d.fit === "contain" ? { fit: d.fit } : {}),
        },
      };
    }
    case "status": {
      if (d.state !== "ok" && d.state !== "warn" && d.state !== "error" && d.state !== "off") return null;
      if (typeof d.label !== "string") return null;
      const val = typeof d.value === "string" ? d.value : isFiniteNum(d.value) ? String(d.value) : undefined;
      const points = Array.isArray(d.points) ? d.points.filter(isFiniteNum).slice(-60) : undefined;
      return {
        render: "status",
        data: {
          state: d.state,
          label: d.label,
          ...(typeof d.title === "string" ? { title: d.title } : {}),
          ...(val !== undefined ? { value: val } : {}),
          ...(typeof d.unit === "string" ? { unit: d.unit } : {}),
          ...(typeof d.detail === "string" ? { detail: d.detail } : {}),
          ...(points && points.length > 0 ? { points } : {}),
        },
      };
    }
    default:
      return null;
  }
}

function parseNotice(v: unknown, now: number): DeckNotice | null {
  if (!isObj(v)) return null;
  const title = typeof v.title === "string" ? v.title : typeof v.text === "string" ? v.text : "";
  if (!title && typeof v.body !== "string") return null;
  const level = v.level === "warn" || v.level === "alert" ? v.level : "info";
  const id =
    typeof v.id === "string" && v.id
      ? v.id
      : isFiniteNum(v.id)
        ? String(v.id)
        : `${now}-${title.slice(0, 16)}`;
  return {
    id,
    title,
    ...(typeof v.body === "string" && v.body ? { body: v.body } : {}),
    level,
    at: asMs(v.at ?? v.time, now),
    ...(isFiniteNum(v.ttl) ? { ttl: v.ttl } : {}),
  };
}

function parsePushedEntry(v: unknown, now: number): PushedValue | null {
  if (v === null) return null;
  if (typeof v === "string" || isFiniteNum(v)) {
    return { value: v, at: now };
  }
  if (!isObj(v)) return null;
  const value = typeof v.value === "string" || isFiniteNum(v.value) ? v.value : "";
  return {
    value,
    ...(typeof v.sub === "string" ? { sub: v.sub } : {}),
    ...(typeof v.unit === "string" ? { unit: v.unit } : {}),
    ...(isFiniteNum(v.ttl) ? { ttl: v.ttl } : {}),
    at: asMs(v.at, now),
  };
}

export function applyWsMessage(state: DeckState, msg: unknown, now: number = Date.now()): DeckState {
  if (!isObj(msg) || typeof msg.type !== "string") return state;

  switch (msg.type) {
    case "hello": {
      const deviceId =
        typeof msg.deviceId === "string"
          ? msg.deviceId || null
          : msg.deviceId === null
            ? null
            : state.deviceId;
      return {
        ...state,
        deviceId,
        localSession: Boolean(msg.local),
        status: "online",
        notice: "",
        closeCode: null,
      };
    }

    case "layout": {
      if (!isLayoutLike(msg.layout)) return state;
      return { ...state, layout: msg.layout };
    }

    case "stats": {
      const stats = parseStats(msg.stats);
      if (!stats) return state;
      const memPct =
        stats.memTotal > 0 ? clamp(Math.round((stats.memUsed / stats.memTotal) * 1000) / 10, 0, 100) : 0;
      const h = state.statsHistory;
      return {
        ...state,
        stats,
        statsHistory: {
          cpu: pushHistory(h.cpu, stats.cpu),
          gpu: stats.gpu ? pushHistory(h.gpu, stats.gpu.util) : h.gpu,
          memPct: pushHistory(h.memPct, memPct),
          rx: pushHistory(h.rx, stats.net.rx),
          tx: pushHistory(h.tx, stats.net.tx),
          load: pushHistory(h.load, stats.load[0]),
        },
      };
    }

    case "media": {
      const next = parseMedia(msg.media);
      if (next) {
        const sameTrack =
          state.media &&
          state.media.app === next.app &&
          state.media.title === next.title &&
          state.media.artist === next.artist;
        const merged: Media =
          !next.artwork && sameTrack && state.media?.artwork ? { ...next, artwork: state.media.artwork } : next;
        return { ...state, media: merged, lastMedia: null };
      }
      const fromLast = parseMedia(msg.last);
      const lastMedia = fromLast
        ? { ...fromLast, playing: false }
        : state.media
          ? { ...state.media, playing: false }
          : state.lastMedia;
      return { ...state, media: null, lastMedia };
    }

    case "ai": {
      if (msg.ai === null) return { ...state, ai: null };
      if (!isAiSnapshotLike(msg.ai)) return state;
      return { ...state, ai: msg.ai };
    }

    case "permission": {
      const req = msg.request;
      if (!isPermissionLike(req)) return state;
      if (state.perms.some((p) => p.id === req.id)) return state;
      return { ...state, perms: [...state.perms, req] };
    }

    case "permission-resolved": {
      if (typeof msg.id !== "string") return state;
      return { ...state, perms: state.perms.filter((p) => p.id !== msg.id) };
    }

    case "question": {
      const req = msg.request;
      if (!isQuestionLike(req)) return state;
      if (state.questions.some((q) => q.id === req.id)) return state;
      return { ...state, questions: [...state.questions, req] };
    }

    case "question-resolved": {
      if (typeof msg.id !== "string") return state;
      return { ...state, questions: state.questions.filter((q) => q.id !== msg.id) };
    }

    case "hass": {
      const prevEntities = state.hass?.entities ?? {};
      const nextEntities: Record<string, PhoneEntity> = { ...prevEntities };
      if (isObj(msg.entities)) {
        for (const [id, val] of Object.entries(msg.entities)) {
          if (val === null) {
            delete nextEntities[id];
          } else if (isObj(val)) {
            const existing = nextEntities[id];
            if (existing) {
              const merged = { ...existing, ...val };
              if (isPhoneEntityLike(merged)) nextEntities[id] = merged;
            } else if (isPhoneEntityLike(val)) {
              nextEntities[id] = val;
            } else if (typeof val.state === "string") {
              const domain = id.split(".")[0] ?? "entity";
              nextEntities[id] = {
                state: val.state,
                name: typeof val.name === "string" ? val.name : id,
                domain: typeof val.domain === "string" ? val.domain : domain,
                ...(typeof val.unit === "string" ? { unit: val.unit } : {}),
                ...(typeof val.icon === "string" ? { icon: val.icon } : {}),
                ...(isObj(val.attrs) ? { attrs: val.attrs } : {}),
              };
            }
          }
        }
      }
      const nextHass: HassState = {
        entities: nextEntities,
        connected: msg.connected !== false,
      };
      return { ...state, hass: nextHass };
    }

    case "weather": {
      if (!isObj(msg.items)) return state;
      const nextWeather: Record<string, WeatherData> = { ...state.weather };
      for (const [id, val] of Object.entries(msg.items)) {
        if (val === null) {
          delete nextWeather[id];
        } else if (isObj(val)) {
          const parsed = asWeatherData(val);
          if (parsed) nextWeather[id] = parsed;
        }
      }
      return { ...state, weather: nextWeather };
    }

    case "pushed": {
      const nextPushed: Record<string, PushedValue> = { ...state.pushed };
      if (isObj(msg.values)) {
        for (const [key, val] of Object.entries(msg.values)) {
          if (!key) continue;
          if (val === null) {
            delete nextPushed[key];
          } else {
            const parsed = parsePushedEntry(val, now);
            if (parsed) nextPushed[key] = parsed;
          }
        }
      } else if (typeof msg.key === "string" && msg.key) {
        const rawEntry =
          msg.value !== undefined
            ? { value: msg.value, sub: msg.sub, unit: msg.unit, ttl: msg.ttl, at: msg.at }
            : msg.data;
        if (rawEntry === null) {
          delete nextPushed[msg.key];
        } else {
          const parsed = parsePushedEntry(rawEntry, now);
          if (parsed) nextPushed[msg.key] = parsed;
        }
      }
      return { ...state, pushed: nextPushed };
    }

    case "plugin": {
      if (!isObj(msg.items)) return state;
      const nextPlugins: Record<string, TuiPluginSlot> = { ...state.plugins };
      for (const [tileId, raw] of Object.entries(msg.items)) {
        if (raw === null) {
          nextPlugins[tileId] = null;
        } else {
          nextPlugins[tileId] = parsePluginSlot(raw);
        }
      }
      return { ...state, plugins: nextPlugins };
    }

    case "notifications": {
      const rawList = Array.isArray(msg.items)
        ? msg.items
        : Array.isArray(msg.list)
          ? msg.list
          : Array.isArray(msg.notes)
            ? msg.notes
            : null;
      if (!rawList) return state;
      const notes = rawList
        .map((item) => parseNotice(item, now))
        .filter((n): n is DeckNotice => n !== null)
        .sort((a, b) => b.at - a.at)
        .slice(0, MAX_NOTES);
      return { ...state, notes };
    }

    case "notify": {
      const note = parseNotice(msg.notification ?? msg, now);
      if (!note) return state;
      const deduped = state.notes.filter((n) => n.id !== note.id);
      return { ...state, notes: [note, ...deduped].slice(0, MAX_NOTES) };
    }

    case "goto": {
      const pageId =
        typeof msg.pageId === "string"
          ? msg.pageId
          : typeof msg.page === "string"
            ? msg.page
            : "";
      if (!pageId) return state;
      const countdown = isFiniteNum(msg.countdown) ? clamp(msg.countdown, 0, 60) : 3;
      const id =
        typeof msg.id === "string" && msg.id
          ? msg.id
          : isFiniteNum(msg.id)
            ? String(msg.id)
            : String(now);
      return {
        ...state,
        goto: {
          id,
          pageId,
          countdown,
          ...(typeof msg.reason === "string" && msg.reason ? { reason: msg.reason } : {}),
          at: now,
        },
      };
    }

    case "theme-override": {
      const modeOverride = msg.mode === "light" || msg.mode === "dark" ? msg.mode : null;
      return { ...state, modeOverride };
    }

    case "sounds-playing": {
      if (!Array.isArray(msg.ids)) return state;
      const sounds: string[] = [];
      for (const entry of msg.ids) {
        if (typeof entry === "string" && entry) {
          sounds.push(soundKey(entry));
        } else if (isObj(entry) && typeof entry.id === "string" && entry.id) {
          sounds.push(soundKey(entry.id));
        }
      }
      return { ...state, sounds };
    }

    case "stop-sounds": {
      return { ...state, sounds: [] };
    }

    case "sleep": {
      return { ...state, sleepAt: now };
    }

    case "onair": {
      const onair = parseOnAir(msg);
      return onair ? { ...state, onair } : state;
    }

    case "processes": {
      if (!Array.isArray(msg.processes)) return state;
      const processes: ProcessInfo[] = [];
      for (const row of msg.processes.slice(0, 20)) {
        if (!isObj(row) || typeof row.name !== "string" || !isFiniteNum(row.cpu)) continue;
        processes.push({
          pid: isFiniteNum(row.pid) ? row.pid : 0,
          name: row.name,
          cpu: row.cpu,
          mem: isFiniteNum(row.mem) ? row.mem : 0,
        });
      }
      return { ...state, processes };
    }

    case "pair-revoked": {
      return {
        ...state,
        status: "pair",
        deviceId: null,
        perms: [],
        questions: [],
        notice: "This device was unpaired. Pair again to continue.",
      };
    }

    default:
      return state;
  }
}

export function applyConnectionStatus(
  state: DeckState,
  status: ConnectionStatus,
  opts?: { notice?: string; closeCode?: number | null },
): DeckState {
  const notice =
    opts?.notice !== undefined ? opts.notice : status === "online" ? "" : state.notice;
  const closeCode =
    opts?.closeCode !== undefined ? opts.closeCode : status === "online" ? null : state.closeCode;
  const clearPrompts = status === "offline" || status === "pair";
  return {
    ...state,
    status,
    notice,
    closeCode,
    ...(clearPrompts ? { perms: [], questions: [] } : {}),
  };
}

export function resolveActivePage(
  layout: Layout | null,
  activePageId: string | null,
  preferred?: string,
): Page | null {
  if (!layout || layout.pages.length === 0) return null;
  if (preferred) {
    const byExactId = layout.pages.find((p) => p.id === preferred);
    if (byExactId) return byExactId;
    const lower = preferred.toLowerCase();
    const byName = layout.pages.find((p) => p.name.toLowerCase() === lower);
    if (byName) return byName;
    const byIdCi = layout.pages.find((p) => p.id.toLowerCase() === lower);
    if (byIdCi) return byIdCi;
  }
  if (activePageId) {
    const active = layout.pages.find((p) => p.id === activePageId);
    if (active) return active;
  }
  return layout.pages[0] ?? null;
}

export function isGridMode(page: Page | null, cols: number): boolean {
  if (!page) return false;
  return cols >= page.columns * 9;
}

export function itemBounds(item: Item, page: Page): { x: number; y: number; w: number; h: number } {
  const x = clamp(item.x ?? 0, 0, Math.max(0, page.columns - 1));
  const y = clamp(item.y ?? 0, 0, Math.max(0, page.rows - 1));
  const w = clamp(item.w ?? 1, 1, Math.max(1, page.columns - x));
  const h = clamp(item.h ?? 1, 1, Math.max(1, page.rows - y));
  return { x, y, w, h };
}

export function sortedPageItems(page: Page): Item[] {
  return page.items.slice().sort((a, b) => {
    const ay = a.y ?? 0;
    const by = b.y ?? 0;
    if (ay !== by) return ay - by;
    return (a.x ?? 0) - (b.x ?? 0);
  });
}

export function findTileAt(page: Page, x: number, y: number): Item | null {
  for (const item of page.items) {
    const b = itemBounds(item, page);
    if (x >= b.x && x < b.x + b.w && y >= b.y && y < b.y + b.h) {
      return item;
    }
  }
  return null;
}

export function focusedItem(page: Page | null, ui: TuiUiState, gridMode: boolean): Item | null {
  if (!page || page.items.length === 0) return null;
  if (gridMode) {
    return findTileAt(page, ui.cursorX, ui.cursorY);
  }
  const items = sortedPageItems(page);
  const idx = clamp(ui.listIndex, 0, Math.max(0, items.length - 1));
  return items[idx] ?? null;
}

export function extractCardButtons(node: CardNode): CardButtonNode[] {
  const out: CardButtonNode[] = [];
  const walk = (n: CardNode): void => {
    if (n.t === "button") {
      out.push(n);
    } else if (n.t === "row" || n.t === "col") {
      for (const child of n.children) walk(child);
    }
  };
  walk(node);
  return out;
}

function focusFirstItemOnPage(ui: TuiUiState, page: Page | null): TuiUiState {
  if (!page || page.items.length === 0) {
    return { ...ui, activePageId: page?.id ?? null, cursorX: 0, cursorY: 0, listIndex: 0 };
  }
  const sorted = sortedPageItems(page);
  const first = sorted[0]!;
  const b = itemBounds(first, page);
  return {
    ...ui,
    activePageId: page.id,
    cursorX: b.x,
    cursorY: b.y,
    listIndex: 0,
  };
}

export function syncUiWithDeck(
  ui: TuiUiState,
  deck: DeckState,
  opts: { readOnly: boolean; preferredPage?: string },
): TuiUiState {
  const hasCurrent =
    ui.activePageId !== null && !!deck.layout?.pages.some((p) => p.id === ui.activePageId);
  const page = hasCurrent
    ? resolveActivePage(deck.layout, ui.activePageId)
    : resolveActivePage(deck.layout, ui.activePageId, opts.preferredPage);

  let next: TuiUiState = ui;
  const gotoPage =
    deck.goto && deck.goto.id !== ui.appliedGotoId
      ? resolveActivePage(deck.layout, null, deck.goto.pageId)
      : null;

  if (gotoPage && deck.goto) {
    next = {
      ...focusFirstItemOnPage(next, gotoPage),
      appliedGotoId: deck.goto.id,
    };
  } else {
    const nextPageId = page?.id ?? null;

    if (nextPageId !== ui.activePageId) {
      next = focusFirstItemOnPage(next, page);
    } else if (page) {
      const cx = clamp(next.cursorX, 0, Math.max(0, page.columns - 1));
      const cy = clamp(next.cursorY, 0, Math.max(0, page.rows - 1));
      const li = clamp(next.listIndex, 0, Math.max(0, page.items.length - 1));
      if (cx !== next.cursorX || cy !== next.cursorY || li !== next.listIndex) {
        next = { ...next, cursorX: cx, cursorY: cy, listIndex: li };
      }
    }
  }

  if (next.modal.kind === "permission") {
    const permId = next.modal.id;
    if (!deck.perms.some((p) => p.id === permId)) {
      next = { ...next, modal: { kind: "none" } };
    }
  } else if (next.modal.kind === "question") {
    const qId = next.modal.id;
    if (!deck.questions.some((q) => q.id === qId)) {
      next = { ...next, modal: { kind: "none" } };
    }
  } else if (next.modal.kind === "entity") {
    const { pageId, itemId } = next.modal;
    const exists = deck.layout?.pages.some(
      (p) => p.id === pageId && p.items.some((it) => it.id === itemId),
    );
    if (!exists) next = { ...next, modal: { kind: "none" } };
  } else if (next.modal.kind === "plugin") {
    const { pageId, itemId } = next.modal;
    const exists = deck.layout?.pages.some(
      (p) => p.id === pageId && p.items.some((it) => it.id === itemId),
    );
    if (!exists) next = { ...next, modal: { kind: "none" } };
  }

  if (!opts.readOnly && next.modal.kind === "none") {
    const dismissed = new Set(next.dismissedPromptIds);
    const pendingPerm = deck.perms.find((p) => !dismissed.has(p.id));
    if (pendingPerm) {
      next = { ...next, modal: { kind: "permission", id: pendingPerm.id } };
    } else {
      const pendingQuestion = deck.questions.find((q) => !dismissed.has(q.id));
      if (pendingQuestion) {
        next = {
          ...next,
          modal: {
            kind: "question",
            id: pendingQuestion.id,
            step: 0,
            selected: [],
            answers: {},
            other: [],
            customMode: false,
            customText: "",
          },
        };
      }
    }
  }

  return next;
}

function moveCursorGrid(ui: TuiUiState, page: Page, dx: number, dy: number): TuiUiState {
  if (dx === 0 && dy === 0) return ui;
  const items = sortedPageItems(page);
  if (items.length === 0) {
    return {
      ...ui,
      cursorX: clamp(ui.cursorX + dx, 0, Math.max(0, page.columns - 1)),
      cursorY: clamp(ui.cursorY + dy, 0, Math.max(0, page.rows - 1)),
      listIndex: 0,
    };
  }

  const cur = findTileAt(page, ui.cursorX, ui.cursorY);
  const curB = cur ? itemBounds(cur, page) : { x: ui.cursorX, y: ui.cursorY, w: 1, h: 1 };

  const stepX = dx > 0 ? curB.x + curB.w : dx < 0 ? curB.x - 1 : ui.cursorX;
  const stepY = dy > 0 ? curB.y + curB.h : dy < 0 ? curB.y - 1 : ui.cursorY;

  if (stepX >= 0 && stepX < page.columns && stepY >= 0 && stepY < page.rows) {
    const direct = findTileAt(page, stepX, stepY);
    if (direct && direct.id !== cur?.id) {
      const db = itemBounds(direct, page);
      const nextX = dx !== 0 ? db.x : clamp(ui.cursorX, db.x, db.x + db.w - 1);
      const nextY = dy !== 0 ? db.y : clamp(ui.cursorY, db.y, db.y + db.h - 1);
      const listIdx = Math.max(0, items.findIndex((it) => it.id === direct.id));
      return { ...ui, cursorX: nextX, cursorY: nextY, listIndex: listIdx };
    }
  }

  const curCx = curB.x + curB.w / 2;
  const curCy = curB.y + curB.h / 2;
  let best: Item | null = null;
  let bestScore = Number.POSITIVE_INFINITY;

  for (const cand of items) {
    if (cur && cand.id === cur.id) continue;
    const b = itemBounds(cand, page);
    const inDir =
      (dx > 0 && b.x >= curB.x + curB.w) ||
      (dx < 0 && b.x + b.w <= curB.x) ||
      (dy > 0 && b.y >= curB.y + curB.h) ||
      (dy < 0 && b.y + b.h <= curB.y);
    if (!inDir) continue;

    const candCx = b.x + b.w / 2;
    const candCy = b.y + b.h / 2;
    const laneOverlap =
      dx !== 0
        ? b.y < curB.y + curB.h && b.y + b.h > curB.y
        : b.x < curB.x + curB.w && b.x + b.w > curB.x;

    const primaryDist =
      dx > 0
        ? b.x - (curB.x + curB.w)
        : dx < 0
          ? curB.x - (b.x + b.w)
          : dy > 0
            ? b.y - (curB.y + curB.h)
            : curB.y - (b.y + b.h);
    const crossDist = dx !== 0 ? Math.abs(candCy - curCy) : Math.abs(candCx - curCx);
    const score = (laneOverlap ? 0 : 1000) + primaryDist * 10 + crossDist;

    if (score < bestScore) {
      bestScore = score;
      best = cand;
    }
  }

  if (best) {
    const db = itemBounds(best, page);
    const nextX = dx !== 0 ? db.x : clamp(ui.cursorX, db.x, db.x + db.w - 1);
    const nextY = dy !== 0 ? db.y : clamp(ui.cursorY, db.y, db.y + db.h - 1);
    const listIdx = Math.max(0, items.findIndex((it) => it.id === best.id));
    return { ...ui, cursorX: nextX, cursorY: nextY, listIndex: listIdx };
  }

  return ui;
}

function moveCursorList(ui: TuiUiState, page: Page, delta: number): TuiUiState {
  const items = sortedPageItems(page);
  if (items.length === 0) return { ...ui, listIndex: 0 };
  const nextIdx = clamp(ui.listIndex + delta, 0, items.length - 1);
  const item = items[nextIdx]!;
  const b = itemBounds(item, page);
  return { ...ui, listIndex: nextIdx, cursorX: b.x, cursorY: b.y };
}

function readOnlyReject(ui: TuiUiState, now: number): { ui: TuiUiState; commands: TuiCommand[] } {
  return {
    ui: { ...ui, toast: { text: "Read-only mode", ok: false, at: now } },
    commands: [],
  };
}

function dismissPrompt(ui: TuiUiState, id: string): TuiUiState {
  const dismissedPromptIds = ui.dismissedPromptIds.includes(id)
    ? ui.dismissedPromptIds
    : [...ui.dismissedPromptIds, id];
  return { ...ui, modal: { kind: "none" }, dismissedPromptIds };
}

function activateItem(
  ui: TuiUiState,
  deck: DeckState,
  page: Page,
  item: Item,
  opts: { readOnly: boolean; now: number },
): { ui: TuiUiState; commands: TuiCommand[] } {
  if (item.kind === "button") {
    if (item.action?.type === "page") {
      const target = resolveActivePage(deck.layout, null, item.action.page);
      if (!target) {
        return {
          ui: { ...ui, toast: { text: `Page "${item.action.page}" not found`, ok: false, at: opts.now } },
          commands: [],
        };
      }
      return { ui: focusFirstItemOnPage(ui, target), commands: [] };
    }
    if (opts.readOnly) return readOnlyReject(ui, opts.now);
    return { ui, commands: [{ kind: "press", pageId: page.id, itemId: item.id }] };
  }

  switch (item.widget) {
    case "nowplaying":
      return { ui: { ...ui, modal: { kind: "media" } }, commands: [] };

    case "notifications":
      return { ui: { ...ui, modal: { kind: "notifications" } }, commands: [] };

    case "entity": {
      if (opts.readOnly) return readOnlyReject(ui, opts.now);
      if (item.entity?.readOnly) return { ui, commands: [] };
      return { ui: { ...ui, modal: { kind: "entity", pageId: page.id, itemId: item.id } }, commands: [] };
    }

    case "plugin": {
      const slot = deck.plugins[item.id];
      if (slot && "render" in slot && slot.render === "card") {
        const buttons = extractCardButtons(slot.data.root);
        if (buttons.length > 0) {
          return {
            ui: { ...ui, modal: { kind: "plugin", pageId: page.id, itemId: item.id, selectedAction: 0 } },
            commands: [],
          };
        }
      }
      return { ui, commands: [] };
    }

    case "onair": {
      if (!item.action) return { ui, commands: [] };
      if (opts.readOnly) return readOnlyReject(ui, opts.now);
      return { ui, commands: [{ kind: "press", pageId: page.id, itemId: item.id }] };
    }

    case "clock":
    case "cpu":
    case "gpu":
    case "memory":
    case "uptime":
    case "load":
    case "network":
    case "quota":
    case "sessions":
    case "weather":
    case "value":
    case "processes":
      return { ui, commands: [] };

    default: {
      const _exhaustive: never = item.widget;
      return _exhaustive;
    }
  }
}

function reducePermissionModal(
  ui: TuiUiState,
  modal: Extract<TuiModal, { kind: "permission" }>,
  ev: TuiInputEvent,
  opts: { readOnly: boolean; now: number },
): { ui: TuiUiState; commands: TuiCommand[] } {
  const answer = (decision: "allow" | "deny"): { ui: TuiUiState; commands: TuiCommand[] } => {
    if (opts.readOnly) return readOnlyReject(ui, opts.now);
    return {
      ui: dismissPrompt(ui, modal.id),
      commands: [{ kind: "permission-answer", id: modal.id, decision }],
    };
  };

  if (ev.kind === "quit") return { ui, commands: [{ kind: "quit" }] };
  if (ev.kind === "esc") return { ui: dismissPrompt(ui, modal.id), commands: [] };
  if (ev.kind === "key") {
    if (ev.key === "q") return { ui, commands: [{ kind: "quit" }] };
    if (ev.key === "y" || ev.key === "a") return answer("allow");
    if (ev.key === "n" || ev.key === "d") return answer("deny");
  }
  return { ui, commands: [] };
}

function reduceQuestionModal(
  ui: TuiUiState,
  deck: DeckState,
  modal: Extract<TuiModal, { kind: "question" }>,
  ev: TuiInputEvent,
  opts: { readOnly: boolean; now: number },
): { ui: TuiUiState; commands: TuiCommand[] } {
  if (ev.kind === "quit") return { ui, commands: [{ kind: "quit" }] };

  const req = deck.questions.find((q) => q.id === modal.id);
  const question = req ? req.questions[modal.step] ?? req.questions[0] : undefined;
  const isMulti = question?.multiSelect === true;

  const commitStep = (value: string, isOther: boolean): { ui: TuiUiState; commands: TuiCommand[] } => {
    if (!req || !question) return { ui, commands: [] };
    if (opts.readOnly) return readOnlyReject(ui, opts.now);
    const answers = { ...modal.answers, [question.question]: value };
    const other = isOther
      ? (modal.other.includes(question.question) ? modal.other : [...modal.other, question.question])
      : modal.other.filter((q) => q !== question.question);
    if (modal.step + 1 < req.questions.length) {
      return {
        ui: {
          ...ui,
          modal: {
            ...modal,
            step: modal.step + 1,
            selected: [],
            answers,
            other,
            customMode: false,
            customText: "",
          },
        },
        commands: [],
      };
    }
    return {
      ui: dismissPrompt(ui, modal.id),
      commands: [
        {
          kind: "question-answer",
          id: modal.id,
          answers,
          ...(other.length > 0 ? { other } : {}),
        },
      ],
    };
  };

  if (modal.customMode) {
    if (ev.kind === "esc") {
      return { ui: { ...ui, modal: { ...modal, customMode: false, customText: "" } }, commands: [] };
    }
    if (ev.kind === "backspace") {
      return { ui: { ...ui, modal: { ...modal, customText: modal.customText.slice(0, -1) } }, commands: [] };
    }
    if (ev.kind === "activate") {
      const text = modal.customText.trim();
      if (!text || !question) return { ui, commands: [] };
      return commitStep(text, true);
    }
    if (ev.kind === "key") {
      const ch = ev.key === "space" ? " " : ev.key.length === 1 ? ev.key : "";
      if (ch) {
        return { ui: { ...ui, modal: { ...modal, customText: modal.customText + ch } }, commands: [] };
      }
    }
    return { ui, commands: [] };
  }

  if (ev.kind === "esc") return { ui: dismissPrompt(ui, modal.id), commands: [] };
  if (ev.kind === "key" && ev.key === "q") return { ui, commands: [{ kind: "quit" }] };
  if (!question) return { ui, commands: [] };

  if (ev.kind === "key" && ev.key === "o") {
    return { ui: { ...ui, modal: { ...modal, customMode: true } }, commands: [] };
  }

  if (ev.kind === "key" && /^[1-9]$/.test(ev.key)) {
    const idx = Number(ev.key) - 1;
    if (idx >= question.options.length) return { ui, commands: [] };
    if (isMulti) {
      const selected = modal.selected.includes(idx)
        ? modal.selected.filter((i) => i !== idx)
        : [...modal.selected, idx].sort((a, b) => a - b);
      return { ui: { ...ui, modal: { ...modal, selected } }, commands: [] };
    }
    const label = question.options[idx]!.label;
    return commitStep(label, false);
  }

  if (isMulti && (ev.kind === "activate" || (ev.kind === "key" && ev.key === "space"))) {
    const labels = modal.selected
      .slice()
      .sort((a, b) => a - b)
      .map((i) => question.options[i]?.label)
      .filter((l): l is string => typeof l === "string" && l.length > 0);
    if (labels.length === 0) return { ui, commands: [] };
    return commitStep(labels.join(", "), false);
  }

  return { ui, commands: [] };
}

function reduceMediaModal(
  ui: TuiUiState,
  deck: DeckState,
  ev: TuiInputEvent,
  opts: { readOnly: boolean; now: number },
): { ui: TuiUiState; commands: TuiCommand[] } {
  if (ev.kind === "quit") return { ui, commands: [{ kind: "quit" }] };
  if (ev.kind === "esc") return { ui: { ...ui, modal: { kind: "none" } }, commands: [] };
  if (ev.kind !== "key") return { ui, commands: [] };

  if (ev.key === "q") return { ui, commands: [{ kind: "quit" }] };

  const emit = (cmd: TuiCommand): { ui: TuiUiState; commands: TuiCommand[] } =>
    opts.readOnly ? readOnlyReject(ui, opts.now) : { ui, commands: [cmd] };

  const curLevel = deck.stats?.volume?.level ?? 50;
  const curMuted = deck.stats?.volume?.muted ?? false;

  switch (ev.key) {
    case "space":
    case "p":
      return emit({ kind: "media", command: "playpause" });
    case "n":
      return emit({ kind: "media", command: "next" });
    case "b":
    case "P":
      return emit({ kind: "media", command: "previous" });
    case "+":
    case "=":
      return emit({ kind: "volume", level: clamp(Math.round(curLevel + 5), 0, 100) });
    case "-":
    case "_":
      return emit({ kind: "volume", level: clamp(Math.round(curLevel - 5), 0, 100) });
    case "m":
      return emit({ kind: "volume", muted: !curMuted });
    default:
      return { ui, commands: [] };
  }
}

function reduceEntityModal(
  ui: TuiUiState,
  modal: Extract<TuiModal, { kind: "entity" }>,
  ev: TuiInputEvent,
  opts: { readOnly: boolean; now: number },
): { ui: TuiUiState; commands: TuiCommand[] } {
  if (ev.kind === "quit") return { ui, commands: [{ kind: "quit" }] };
  if (ev.kind === "esc") return { ui: { ...ui, modal: { kind: "none" } }, commands: [] };
  if (ev.kind === "key" && ev.key === "q") return { ui, commands: [{ kind: "quit" }] };

  const emit = (op: string, value?: unknown): { ui: TuiUiState; commands: TuiCommand[] } =>
    opts.readOnly
      ? readOnlyReject(ui, opts.now)
      : {
          ui,
          commands: [{ kind: "hass-control", pageId: modal.pageId, itemId: modal.itemId, op, ...(value !== undefined ? { value } : {}) }],
        };

  if (ev.kind === "activate") return emit("toggle");
  if (ev.kind === "key") {
    if (ev.key === "t" || ev.key === "space") return emit("toggle");
    if (ev.key === "+" || ev.key === "=") return emit("step", 1);
    if (ev.key === "-" || ev.key === "_") return emit("step", -1);
  }
  return { ui, commands: [] };
}

function reducePluginModal(
  ui: TuiUiState,
  deck: DeckState,
  modal: Extract<TuiModal, { kind: "plugin" }>,
  ev: TuiInputEvent,
  opts: { readOnly: boolean; now: number },
): { ui: TuiUiState; commands: TuiCommand[] } {
  if (ev.kind === "quit") return { ui, commands: [{ kind: "quit" }] };
  if (ev.kind === "esc") return { ui: { ...ui, modal: { kind: "none" } }, commands: [] };
  if (ev.kind === "key" && ev.key === "q") return { ui, commands: [{ kind: "quit" }] };

  const slot = deck.plugins[modal.itemId];
  const buttons = slot && "render" in slot && slot.render === "card" ? extractCardButtons(slot.data.root) : [];
  const count = buttons.length;

  const move = (delta: number): { ui: TuiUiState; commands: TuiCommand[] } => {
    if (count === 0) return { ui, commands: [] };
    const selectedAction = clamp(modal.selectedAction + delta, 0, count - 1);
    return { ui: { ...ui, modal: { ...modal, selectedAction } }, commands: [] };
  };

  if (ev.kind === "nav") {
    const delta = ev.dy !== 0 ? ev.dy : ev.dx;
    return move(delta > 0 ? 1 : delta < 0 ? -1 : 0);
  }
  if (ev.kind === "key") {
    if (ev.key === "j" || ev.key === "l") return move(1);
    if (ev.key === "k" || ev.key === "h") return move(-1);
  }

  if (ev.kind === "activate" || (ev.kind === "key" && ev.key === "space")) {
    const btn = buttons[clamp(modal.selectedAction, 0, Math.max(0, count - 1))];
    if (!btn) return { ui, commands: [] };
    if (opts.readOnly) return readOnlyReject(ui, opts.now);
    const args: CardArgs | undefined = btn.args ? { ...btn.args } : undefined;
    return {
      ui,
      commands: [
        {
          kind: "plugin-card-action",
          tile: modal.itemId,
          action: btn.action,
          ...(args ? { args } : {}),
        },
      ],
    };
  }

  return { ui, commands: [] };
}

function reduceModalAction(
  ui: TuiUiState,
  deck: DeckState,
  key: string,
  opts: { readOnly: boolean; now: number },
): { ui: TuiUiState; commands: TuiCommand[] } {
  if (key === "esc" || key === "close" || key === "dismiss") {
    if (ui.modal.kind === "permission" || ui.modal.kind === "question") {
      return { ui: dismissPrompt(ui, ui.modal.id), commands: [] };
    }
    return { ui: { ...ui, modal: { kind: "none" } }, commands: [] };
  }

  switch (ui.modal.kind) {
    case "permission":
      if (key === "allow") return reducePermissionModal(ui, ui.modal, { kind: "key", key: "y" }, opts);
      if (key === "deny") return reducePermissionModal(ui, ui.modal, { kind: "key", key: "n" }, opts);
      return { ui, commands: [] };

    case "question": {
      if (key === "other" || key === "o") {
        return reduceQuestionModal(ui, deck, ui.modal, { kind: "key", key: "o" }, opts);
      }
      if (key === "submit") {
        return reduceQuestionModal(ui, deck, ui.modal, { kind: "activate" }, opts);
      }
      if (key === "release") {
        if (opts.readOnly) return readOnlyReject(ui, opts.now);
        return {
          ui: dismissPrompt(ui, ui.modal.id),
          commands: [{ kind: "question-answer", id: ui.modal.id, release: true }],
        };
      }
      if (key.startsWith("opt:")) {
        const idx = Number(key.slice(4));
        if (Number.isInteger(idx) && idx >= 0 && idx < 9) {
          return reduceQuestionModal(ui, deck, ui.modal, { kind: "key", key: String(idx + 1) }, opts);
        }
      }
      return { ui, commands: [] };
    }

    case "media": {
      const keyMap: Record<string, string> = {
        playpause: "space",
        next: "n",
        previous: "b",
        "vol-up": "+",
        "vol-down": "-",
        mute: "m",
      };
      const mapped = keyMap[key];
      return mapped ? reduceMediaModal(ui, deck, { kind: "key", key: mapped }, opts) : { ui, commands: [] };
    }

    case "entity": {
      if (key === "toggle") return reduceEntityModal(ui, ui.modal, { kind: "activate" }, opts);
      if (key === "step-up") return reduceEntityModal(ui, ui.modal, { kind: "key", key: "+" }, opts);
      if (key === "step-down") return reduceEntityModal(ui, ui.modal, { kind: "key", key: "-" }, opts);
      return { ui, commands: [] };
    }

    case "plugin": {
      if (key === "run") return reducePluginModal(ui, deck, ui.modal, { kind: "activate" }, opts);
      if (key.startsWith("action:")) {
        const idx = Number(key.slice(7));
        if (Number.isInteger(idx) && idx >= 0) {
          const updated: TuiUiState = { ...ui, modal: { ...ui.modal, selectedAction: idx } };
          return reducePluginModal(updated, deck, { ...ui.modal, selectedAction: idx }, { kind: "activate" }, opts);
        }
      }
      return { ui, commands: [] };
    }

    case "help":
    case "notifications":
    case "none":
      return { ui, commands: [] };

    default: {
      const _exhaustive: never = ui.modal;
      return _exhaustive;
    }
  }
}

function handleMouseClick(
  ui: TuiUiState,
  deck: DeckState,
  x: number,
  y: number,
  opts: { readOnly: boolean; cols: number; hitboxes?: Hitbox[]; now: number },
): { ui: TuiUiState; commands: TuiCommand[] } {
  const hitboxes = opts.hitboxes;
  if (!hitboxes || hitboxes.length === 0) return { ui, commands: [] };

  const modalOpen = ui.modal.kind !== "none";
  for (let i = hitboxes.length - 1; i >= 0; i--) {
    const hb = hitboxes[i]!;
    if (x < hb.x1 || x > hb.x2 || y < hb.y1 || y > hb.y2) continue;
    if (modalOpen && hb.target.kind !== "modal-action") continue;

    switch (hb.target.kind) {
      case "modal-action":
        return reduceModalAction(ui, deck, hb.target.key, { readOnly: opts.readOnly, now: opts.now });
      case "page": {
        const target = resolveActivePage(deck.layout, null, hb.target.pageId);
        return target ? { ui: focusFirstItemOnPage(ui, target), commands: [] } : { ui, commands: [] };
      }
      case "tile": {
        const page = resolveActivePage(deck.layout, ui.activePageId);
        if (!page) return { ui, commands: [] };
        const targetId = hb.target.itemId;
        const item = page.items.find((it) => it.id === targetId);
        if (!item) return { ui, commands: [] };
        const sorted = sortedPageItems(page);
        const listIndex = Math.max(0, sorted.findIndex((it) => it.id === item.id));
        const focused: TuiUiState = {
          ...ui,
          activePageId: page.id,
          cursorX: hb.target.x,
          cursorY: hb.target.y,
          listIndex,
        };
        return activateItem(focused, deck, page, item, { readOnly: opts.readOnly, now: opts.now });
      }
      default: {
        const _exhaustive: never = hb.target;
        return _exhaustive;
      }
    }
  }

  return { ui, commands: [] };
}

export function reduceUiEvent(
  ui: TuiUiState,
  deck: DeckState,
  ev: TuiInputEvent,
  opts: { readOnly: boolean; cols: number; hitboxes?: Hitbox[]; now?: number },
): { ui: TuiUiState; commands: TuiCommand[] } {
  const now = opts.now ?? Date.now();

  if (ev.kind === "mouse-click") {
    return handleMouseClick(ui, deck, ev.x, ev.y, {
      readOnly: opts.readOnly,
      cols: opts.cols,
      hitboxes: opts.hitboxes,
      now,
    });
  }

  switch (ui.modal.kind) {
    case "permission":
      return reducePermissionModal(ui, ui.modal, ev, { readOnly: opts.readOnly, now });
    case "question":
      return reduceQuestionModal(ui, deck, ui.modal, ev, { readOnly: opts.readOnly, now });
    case "media":
      return reduceMediaModal(ui, deck, ev, { readOnly: opts.readOnly, now });
    case "entity":
      return reduceEntityModal(ui, ui.modal, ev, { readOnly: opts.readOnly, now });
    case "plugin":
      return reducePluginModal(ui, deck, ui.modal, ev, { readOnly: opts.readOnly, now });
    case "help": {
      if (ev.kind === "quit" || (ev.kind === "key" && ev.key === "q")) {
        return { ui, commands: [{ kind: "quit" }] };
      }
      if (ev.kind === "esc" || (ev.kind === "key" && ev.key === "?")) {
        return { ui: { ...ui, modal: { kind: "none" } }, commands: [] };
      }
      return { ui, commands: [] };
    }
    case "notifications": {
      if (ev.kind === "quit" || (ev.kind === "key" && ev.key === "q")) {
        return { ui, commands: [{ kind: "quit" }] };
      }
      if (ev.kind === "esc" || (ev.kind === "key" && ev.key === "n")) {
        return { ui: { ...ui, modal: { kind: "none" } }, commands: [] };
      }
      return { ui, commands: [] };
    }
    case "none":
      break;
    default: {
      const _exhaustive: never = ui.modal;
      return _exhaustive;
    }
  }

  const pages = deck.layout?.pages ?? [];
  const page = resolveActivePage(deck.layout, ui.activePageId);
  const gridMode = isGridMode(page, opts.cols);

  const switchPageByDelta = (delta: number): { ui: TuiUiState; commands: TuiCommand[] } => {
    if (pages.length === 0) return { ui, commands: [] };
    const curIdx = page ? pages.findIndex((p) => p.id === page.id) : 0;
    const nextIdx = (Math.max(0, curIdx) + delta + pages.length) % pages.length;
    return { ui: focusFirstItemOnPage(ui, pages[nextIdx]!), commands: [] };
  };

  switch (ev.kind) {
    case "quit":
      return { ui, commands: [{ kind: "quit" }] };

    case "nav": {
      if (!page) return { ui, commands: [] };
      const nextUi = gridMode
        ? moveCursorGrid(ui, page, ev.dx, ev.dy)
        : moveCursorList(ui, page, ev.dy !== 0 ? ev.dy : ev.dx);
      return { ui: nextUi, commands: [] };
    }

    case "activate": {
      if (!page) return { ui, commands: [] };
      const item = focusedItem(page, ui, gridMode);
      if (!item) return { ui, commands: [] };
      return activateItem(ui, deck, page, item, { readOnly: opts.readOnly, now });
    }

    case "esc":
    case "backspace":
      return { ui, commands: [] };

    case "key": {
      if (ev.key === "q") return { ui, commands: [{ kind: "quit" }] };
      if (ev.key === "r") return { ui, commands: [{ kind: "reconnect" }] };
      if (ev.key === "?") return { ui: { ...ui, modal: { kind: "help" } }, commands: [] };
      if (ev.key === "n") return { ui: { ...ui, modal: { kind: "notifications" } }, commands: [] };
      if (ev.key === "p") {
        const perm = deck.perms[0];
        if (perm) {
          return {
            ui: {
              ...ui,
              modal: { kind: "permission", id: perm.id },
              dismissedPromptIds: ui.dismissedPromptIds.filter((id) => id !== perm.id),
            },
            commands: [],
          };
        }
        const q = deck.questions[0];
        if (q) {
          return {
            ui: {
              ...ui,
              modal: { kind: "question", id: q.id, step: 0, selected: [], answers: {}, other: [], customMode: false, customText: "" },
              dismissedPromptIds: ui.dismissedPromptIds.filter((id) => id !== q.id),
            },
            commands: [],
          };
        }
        return { ui: { ...ui, toast: { text: "No pending prompts", ok: true, at: now } }, commands: [] };
      }

      if (ev.key === "tab" || ev.key === "]") return switchPageByDelta(1);
      if (ev.key === "backtab" || ev.key === "[") return switchPageByDelta(-1);

      if (/^[1-9]$/.test(ev.key)) {
        const idx = Number(ev.key) - 1;
        const target = pages[idx];
        if (!target) return { ui, commands: [] };
        return { ui: focusFirstItemOnPage(ui, target), commands: [] };
      }

      if (ev.key === "space") {
        if (!page) return { ui, commands: [] };
        const item = focusedItem(page, ui, gridMode);
        if (!item) return { ui, commands: [] };
        return activateItem(ui, deck, page, item, { readOnly: opts.readOnly, now });
      }

      if (page && (ev.key === "h" || ev.key === "j" || ev.key === "k" || ev.key === "l")) {
        const dx = ev.key === "h" ? -1 : ev.key === "l" ? 1 : 0;
        const dy = ev.key === "k" ? -1 : ev.key === "j" ? 1 : 0;
        const nextUi = gridMode
          ? moveCursorGrid(ui, page, dx, dy)
          : moveCursorList(ui, page, dy !== 0 ? dy : dx);
        return { ui: nextUi, commands: [] };
      }

      return { ui, commands: [] };
    }

    default: {
      const _exhaustive: never = ev;
      return _exhaustive;
    }
  }
}
